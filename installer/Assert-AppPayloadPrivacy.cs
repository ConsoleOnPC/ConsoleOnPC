using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.RegularExpressions;

var privateOrigin = new Regex(
    @"(?i)(?:\b(?:api\.|www\.)?github\.com[/\\]|\b(?:raw|objects)\.githubusercontent\.com[/\\]|\bfile:/+|[/\\](?:Users|home|Documents and Settings)[/\\])");
var workstationPath = new Regex(
    @"(?i)(?:(?<![a-z0-9])[a-z]:[/\\]|\\\\[^\\/\s]+\\[^\\/\s]+|/(?:mnt/[a-z]|private/var)/)");

try
{
    var payload = args.Single();
    if (Directory.EnumerateFiles(payload, "*.pdb", SearchOption.AllDirectories).Any())
    {
        throw new InvalidDataException("Unexpected symbol file in the installer payload.");
    }

    var managed = Path.Combine(payload, "ConsoleCaptureStudio.dll");
    using (var reader = new PEReader(File.OpenRead(managed)))
    {
        if (!reader.HasMetadata || reader.ReadDebugDirectory().Any(entry => entry.Type != DebugDirectoryEntryType.Reproducible))
        {
            throw new InvalidDataException("Unexpected debug record in the application assembly.");
        }
    }

    if (ContainsPath(managed, privateOrigin, workstationPath))
    {
        throw new InvalidDataException("Workstation or source repository reference in the application assembly.");
    }

    // The stock Microsoft apphost may retain its own CodeView path.
    if (ContainsPath(Path.Combine(payload, "ConsoleCaptureStudio.exe"), privateOrigin))
    {
        throw new InvalidDataException("Private profile or source repository reference in the launcher.");
    }

    foreach (var json in Directory.EnumerateFiles(payload, "*.json", SearchOption.AllDirectories))
    {
        if (ContainsPath(json, privateOrigin, workstationPath))
        {
            throw new InvalidDataException("Workstation or source repository reference in a payload manifest.");
        }
    }

    Console.WriteLine("PASS: installer payload excludes debug symbols and private source references.");
    return 0;
}
catch (InvalidDataException error)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}
catch (Exception)
{
    Console.Error.WriteLine("Could not inspect the installer payload metadata.");
    return 1;
}

static bool ContainsPath(string file, params Regex[] patterns)
{
    var bytes = File.ReadAllBytes(file);
    // PE metadata and resources may use UTF-8 or UTF-16LE at either byte alignment.
    return patterns.Any(pattern =>
        pattern.IsMatch(Encoding.Latin1.GetString(bytes)) ||
        pattern.IsMatch(Encoding.Unicode.GetString(bytes)) ||
        bytes.Length > 1 && pattern.IsMatch(Encoding.Unicode.GetString(bytes.AsSpan(1))));
}

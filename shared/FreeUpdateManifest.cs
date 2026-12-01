using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ConsoleCaptureStudio.Updates;

internal sealed record FreeUpdateManifest(string Product, string Platform, string Channel, string Version,
    string Url, string Sha256, long Bytes, string[] Changes)
{
    internal const int ManifestLimit = 8192;
    internal const long InstallerLimit = 512L * 1024 * 1024;
    private static readonly byte[] Prefix = Encoding.ASCII.GetBytes("console-capture-studio/free-update/v1\0");

    internal static string Sign(FreeUpdateManifest manifest, RSA signer)
    {
        manifest.Validate(manifest.Channel);
        var payload = JsonSerializer.SerializeToUtf8Bytes(manifest, JsonSerializerOptions.Web);
        var signature = signer.SignData([.. Prefix, .. payload], HashAlgorithmName.SHA256, RSASignaturePadding.Pss);
        var json = JsonSerializer.Serialize(new Envelope(Convert.ToBase64String(payload),
            Convert.ToBase64String(signature)), JsonSerializerOptions.Web);
        if (Encoding.UTF8.GetByteCount(json) > ManifestLimit)
            throw new InvalidDataException("The release notes exceed the update feed limit.");
        return json;
    }

    internal static FreeUpdateManifest Verify(string json, string channel, RSA verifier)
    {
        if (Encoding.UTF8.GetByteCount(json) > ManifestLimit)
            throw new InvalidDataException("Update information is too large.");
        var envelope = JsonSerializer.Deserialize<Envelope>(json, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("Update information is missing.");
        var payload = Convert.FromBase64String(envelope.Payload ?? "");
        var signature = Convert.FromBase64String(envelope.Signature ?? "");
        byte[] signedMessage = [.. Prefix, .. payload];
        if (!verifier.VerifyData(signedMessage, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pss))
            throw new InvalidDataException("The free release signature could not be verified.");
        var manifest = JsonSerializer.Deserialize<FreeUpdateManifest>(payload, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("The signed release is empty.");
        manifest.Validate(channel);
        return manifest;
    }

    internal static Uri FeedUri(string channel) => channel switch
    {
        "production" => new("https://consoleonpc.com/updates/windows-x64.json"),
        "staging" => new("https://site-staging.consoleonpc.com/updates/windows-x64.json"),
        _ => throw new InvalidDataException("Unrecognized update channel.")
    };

    internal static string InstallerName(string version, string sha256) =>
        $"GTA6-on-PC-PS5-Display-{version}-compact-online-win-x64-setup-{sha256.ToLowerInvariant()}.exe";

    internal static Uri InstallerUri(string channel, string version, string sha256)
    {
        var host = channel switch
        {
            "production" => "download.consoleonpc.com",
            "staging" => "download-staging.consoleonpc.com",
            _ => throw new InvalidDataException("Unrecognized update channel.")
        };
        return new($"https://{host}/downloads/{InstallerName(version, sha256)}");
    }

    private void Validate(string channel)
    {
        if (Product != UpdateManifest.ProductId || Platform != UpdateManifest.PlatformId || Channel != channel
            || !System.Version.TryParse(Version, out var version) || version.Build < 0 || version.Revision != -1
            || version.ToString(3) != Version || Sha256 is not { Length: 64 } || !Sha256.All(Uri.IsHexDigit)
            || Bytes is <= 0 or > InstallerLimit || Changes is not { Length: > 0 and <= 8 }
            || Changes.Any(change => string.IsNullOrWhiteSpace(change) || change.Length > 240 || change.Any(char.IsControl)))
            throw new InvalidDataException("The signed update has invalid release details.");
        if (!string.Equals(InstallerUri(Channel, Version, Sha256).AbsoluteUri, Url, StringComparison.Ordinal))
            throw new InvalidDataException("The signed update does not point to the official download.");
    }

    private sealed record Envelope(string? Payload, string? Signature);
}

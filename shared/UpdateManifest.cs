using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ConsoleCaptureStudio.Updates;

internal sealed record UpdateManifest(string Product, string Platform, string Version, string Url, string Sha256)
{
    internal const string ProductId = "console-capture-studio";
    internal const string PlatformId = "win-x64";
    private static readonly byte[] Prefix = Encoding.ASCII.GetBytes("console-capture-studio/update/v1\0");

    internal static string Sign(UpdateManifest manifest, RSA signer)
    {
        var envelope = JsonSerializer.SerializeToUtf8Bytes(manifest, JsonSerializerOptions.Web);
        var signature = signer.SignData(Message(envelope), HashAlgorithmName.SHA256, RSASignaturePadding.Pss);
        return JsonSerializer.Serialize(new SignedUpdate(Convert.ToBase64String(envelope), Convert.ToBase64String(signature)), JsonSerializerOptions.Web);
    }

    internal static UpdateManifest Verify(string json, RSA verifier)
    {
        if (json.Length > 8192) throw new InvalidDataException("Update information is too large.");
        var signed = JsonSerializer.Deserialize<SignedUpdate>(json, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("Update information is missing.");
        var body = Convert.FromBase64String(signed.Payload ?? "");
        var signature = Convert.FromBase64String(signed.Signature ?? "");
        if (!verifier.VerifyData(Message(body), signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pss))
            throw new InvalidDataException("The update signature could not be verified.");
        var update = JsonSerializer.Deserialize<UpdateManifest>(body, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("The signed update is empty.");
        update.Validate();
        return update;
    }

    internal void Validate()
    {
        if (Product != ProductId || Platform != PlatformId || !System.Version.TryParse(Version, out var version)
            || version.Build < 0 || version.Revision != -1
            || !Uri.TryCreate(Url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps
            || uri.UserInfo.Length != 0 || uri.Fragment.Length != 0
            || Sha256 is not { Length: 64 } || !Sha256.All(Uri.IsHexDigit))
            throw new InvalidDataException("The signed update has invalid release details.");
    }

    private static byte[] Message(byte[] body) => [..Prefix, ..body];
    private sealed record SignedUpdate(string? Payload, string? Signature);
}

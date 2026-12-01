using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using ConsoleCaptureStudio.Updates;

namespace ConsoleCaptureStudio;

internal sealed record FreeUpdateConfiguration(string Channel, string PublicKeyPem)
{
    internal static FreeUpdateConfiguration? Load(Assembly assembly)
    {
        using var input = assembly.GetManifestResourceStream("FreeUpdateConfiguration.json");
        if (input is null) return null;
        var config = JsonSerializer.Deserialize<FreeUpdateConfiguration>(input, JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("Update configuration is missing.");
        _ = FreeUpdateManifest.FeedUri(config.Channel);
        using var key = config.CreateVerifier();
        return config;
    }

    internal RSA CreateVerifier()
    {
        if (PublicKeyPem is null || !PublicKeyPem.StartsWith("-----BEGIN PUBLIC KEY-----", StringComparison.Ordinal))
            throw new InvalidDataException("The update verification key is invalid.");
        var verifier = RSA.Create();
        try
        {
            verifier.ImportFromPem(PublicKeyPem);
            if (verifier.KeySize < 3072) throw new InvalidDataException("The update verification key is too short.");
            return verifier;
        }
        catch
        {
            verifier.Dispose();
            throw;
        }
    }
}

internal sealed class FreeUpdatePausedException : HttpRequestException
{
    internal FreeUpdatePausedException() : base("Installer downloads are temporarily paused.") { }
}

internal sealed class FreeUpdateClient(FreeUpdateConfiguration configuration, HttpMessageHandler? handler = null)
    : IDisposable
{
    private readonly HttpClient http = new(handler ?? new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(15),
        MaxResponseContentBufferSize = FreeUpdateManifest.ManifestLimit
    };

    internal async Task<FreeUpdateManifest?> CheckAsync(Version current, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, FreeUpdateManifest.FeedUri(configuration.Channel));
        request.Headers.CacheControl = new() { NoCache = true };
        using var response = await http.SendAsync(request, cancellationToken);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        EnsureAvailable(response);
        using var verifier = configuration.CreateVerifier();
        var manifest = FreeUpdateManifest.Verify(await response.Content.ReadAsStringAsync(cancellationToken),
            configuration.Channel, verifier);
        return Version.Parse(manifest.Version) > new Version(current.Major, current.Minor, current.Build) ? manifest : null;
    }

    internal async Task DownloadAsync(FreeUpdateManifest manifest, string destination, IProgress<int>? progress,
        CancellationToken cancellationToken)
    {
        var expectedUri = FreeUpdateManifest.InstallerUri(configuration.Channel, manifest.Version, manifest.Sha256);
        if (manifest.Channel != configuration.Channel || expectedUri.AbsoluteUri != manifest.Url
            || manifest.Bytes is <= 0 or > FreeUpdateManifest.InstallerLimit)
            throw new InvalidDataException("The update is not an official release for this channel.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(10));
        using var response = await http.GetAsync(expectedUri, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        EnsureAvailable(response);
        if (response.StatusCode != HttpStatusCode.OK
            || response.Content.Headers.ContentLength is { } length && length != manifest.Bytes)
            throw new InvalidDataException("The installer download has the wrong length.");

        var partial = destination + "." + Guid.NewGuid().ToString("N") + ".part";
        try
        {
            await using var source = await response.Content.ReadAsStreamAsync(timeout.Token);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long size = 0;
            await using (var file = new FileStream(partial, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                64 * 1024, FileOptions.Asynchronous))
            {
                var bytes = new byte[64 * 1024];
                var lastPercent = -1;
                int count;
                while ((count = await source.ReadAsync(bytes, timeout.Token)) != 0)
                {
                    size += count;
                    if (size > manifest.Bytes) throw new InvalidDataException("The installer download has the wrong length.");
                    hash.AppendData(bytes, 0, count);
                    await file.WriteAsync(bytes.AsMemory(0, count), timeout.Token);
                    var percent = (int)(100L * size / manifest.Bytes);
                    if (percent != lastPercent) progress?.Report(lastPercent = percent);
                }
            }
            if (size != manifest.Bytes
                || !CryptographicOperations.FixedTimeEquals(hash.GetHashAndReset(), Convert.FromHexString(manifest.Sha256)))
                throw new InvalidDataException("The installer did not match the signed release.");
            timeout.Token.ThrowIfCancellationRequested();
            File.Move(partial, destination);
        }
        finally { File.Delete(partial); }
    }

    private static void EnsureAvailable(HttpResponseMessage response)
    {
        if (response.StatusCode == HttpStatusCode.ServiceUnavailable) throw new FreeUpdatePausedException();
        response.EnsureSuccessStatusCode();
    }

    public void Dispose() => http.Dispose();
}

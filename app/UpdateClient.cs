using System.Net;
using System.Security.Cryptography;
using ConsoleCaptureStudio.Updates;

namespace ConsoleCaptureStudio;

internal sealed class UpdateClient(LicenseConfiguration configuration, HttpMessageHandler? handler = null)
{
    private readonly HttpClient http = new(handler ?? new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(15),
        MaxResponseContentBufferSize = 8192
    };

    internal async Task<UpdateManifest?> CheckAsync()
    {
        using var response = await http.GetAsync(new Uri(new Uri(configuration.ServiceUrl), "/updates/windows-x64.json"));
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        using var rsa = RSA.Create();
        rsa.ImportFromPem(configuration.PublicKeyPem);
        var update = UpdateManifest.Verify(await response.Content.ReadAsStringAsync(), rsa);
        var assemblyVersion = typeof(UpdateClient).Assembly.GetName().Version!;
        var current = new Version(assemblyVersion.Major, assemblyVersion.Minor, assemblyVersion.Build);
        return Version.Parse(update.Version) > current ? update : null;
    }

    internal async Task DownloadAsync(UpdateManifest update, string output)
    {
        const int sizeLimit = 512 * 1024 * 1024;
        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(15));
        using var response = await http.GetAsync(update.Url, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength > sizeLimit) throw new InvalidDataException("The installer exceeds the download size limit.");

        var temporary = output + "." + Guid.NewGuid().ToString("N") + ".part";
        try
        {
            await using var source = await response.Content.ReadAsStreamAsync(deadline.Token);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await using (var target = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                var buffer = new byte[65536];
                int count;
                long size = 0;
                while ((count = await source.ReadAsync(buffer, deadline.Token)) != 0)
                {
                    size += count;
                    if (size > sizeLimit) throw new InvalidDataException("The installer exceeds the download size limit.");
                    hash.AppendData(buffer, 0, count);
                    await target.WriteAsync(buffer.AsMemory(0, count), deadline.Token);
                }
            }
            if (!CryptographicOperations.FixedTimeEquals(hash.GetHashAndReset(), Convert.FromHexString(update.Sha256)))
                throw new InvalidDataException("The installer did not match the signed release.");
            File.Move(temporary, output);
        }
        finally { File.Delete(temporary); }
    }
}

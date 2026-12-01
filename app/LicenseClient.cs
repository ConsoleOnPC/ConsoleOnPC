using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;

namespace ConsoleCaptureStudio;

internal sealed record LicenseConfiguration(string ServiceUrl, string PublicKeyPem, string? TrialPurchaseUrl = null)
{
    internal static LicenseConfiguration? Load()
    {
        using var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("LicenseConfiguration.json");
        if (resource is null) return null;
        using var reader = new StreamReader(resource);
        return JsonSerializer.Deserialize<LicenseConfiguration>(reader.ReadToEnd(), JsonSerializerOptions.Web)
            ?? throw new InvalidDataException("Missing license configuration.");
    }
}

internal sealed class LicenseClient
{
    private readonly HttpClient http;
    private readonly string path;
    private readonly string publicKey;
    private readonly Func<string?> trialDevice;
    private readonly TimeProvider trialClock;
    private readonly bool hasExplicitTrialPurchase;
    private LicenseState state;

    internal LicenseClient(LicenseConfiguration config, string path, HttpMessageHandler? handler = null,
        Func<string?>? trialDevice = null, TimeProvider? trialClock = null)
    {
        if (!Uri.TryCreate(config.ServiceUrl, UriKind.Absolute, out var service)
            || service.Scheme != Uri.UriSchemeHttps || !string.IsNullOrEmpty(service.UserInfo)
            || service.AbsolutePath != "/" || service.Query.Length != 0 || service.Fragment.Length != 0)
            throw new InvalidDataException("The license service must use an HTTPS origin.");
        using var rsa = RSA.Create();
        rsa.ImportFromPem(config.PublicKeyPem);
        if (rsa.KeySize < 3072 || !config.PublicKeyPem.TrimStart().StartsWith("-----BEGIN PUBLIC KEY-----", StringComparison.Ordinal))
            throw new InvalidDataException("The license configuration requires an RSA public key of at least 3072 bits.");
        http = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false })
        {
            BaseAddress = service,
            Timeout = TimeSpan.FromSeconds(8),
            MaxResponseContentBufferSize = 8192
        };
        publicKey = config.PublicKeyPem;
        TrialPurchase = config.TrialPurchaseUrl is null ? new Uri(service, "/buy")
            : IsTrialPurchaseUrl(config.TrialPurchaseUrl, out var purchase) ? purchase : null;
        hasExplicitTrialPurchase = config.TrialPurchaseUrl is not null && TrialPurchase is not null;
        this.path = path;
        this.trialDevice = trialDevice ?? TrialDevice.ReadId;
        this.trialClock = trialClock ?? TimeProvider.System;
        state = ReadState();
    }

    internal bool HasKey => state.Key is not null;
    internal bool HasSeenTrial => state.TrialSeen;
    internal bool CanShowTrialRetry => hasExplicitTrialPurchase || HasSeenTrial;
    internal Uri? TrialPurchase { get; }
    internal Uri OrderSupport => new(http.BaseAddress!, "/support/");
    internal FirstPreviewStatus? FirstPreview => state.FirstPreview;
    internal bool NeedsFirstPreviewNotice => state.FirstPreview is { OpenedAt: null } && state.PendingPreview is null;
    internal bool HasPendingFirstPreview => state.PendingPreview is not null;

    internal async Task<TrialAuthorization> CheckTrialAsync(bool start, CancellationToken cancellationToken)
    {
        if (TrialPurchase is null) return new(TrialStatus.Unavailable);
        var deviceId = trialDevice();
        if (deviceId is null) return new(TrialStatus.Unavailable);
        var installationSecret = state.Installation;
        try
        {
            if (start && !File.Exists(path)) Save(state);
            var requestStarted = trialClock.GetTimestamp();
            using var response = await http.PostAsJsonAsync("/v1/trial/authorize",
                new { deviceId, installationSecret, start }, cancellationToken);
            if (response.StatusCode == HttpStatusCode.NotFound) return new(TrialStatus.Disabled);
            if (response.StatusCode != HttpStatusCode.OK) return new(TrialStatus.Unavailable);
            var reply = await response.Content.ReadFromJsonAsync<TrialReply>(cancellationToken);
            var authorization = reply?.Status switch
            {
                "ready" when !start => new(TrialStatus.Ready),
                "expired" => new(TrialStatus.Expired),
                "active" => ReadTrialGrant(reply.Entitlement, deviceId, installationSecret, requestStarted),
                _ => new TrialAuthorization(TrialStatus.Unavailable)
            };
            if ((authorization.Status is TrialStatus.Ready or TrialStatus.Active or TrialStatus.Expired) &&
                (!state.TrialSeen || !File.Exists(path))) Save(state with { TrialSeen = true });
            return authorization;
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException
            or NotSupportedException or OperationCanceledException or CryptographicException or UnauthorizedAccessException)
        {
            return new(TrialStatus.Unavailable);
        }
    }

    private TrialAuthorization ReadTrialGrant(string? token, string deviceId, string installationSecret, long requestStarted)
    {
        var claims = VerifySigned<TrialEntitlement>(token);
        if (claims is not { Product: "console-capture-studio-trial", IssuedAt: > 0 } ||
            claims.Device != deviceId || claims.Installation != TrialDevice.Hash(installationSecret) ||
            claims.ExpiresAt <= claims.IssuedAt || claims.ExpiresAt - claims.IssuedAt > TrialGrant.DurationSeconds)
            return new(TrialStatus.Unavailable);

        // Whole-second claims and request transit can only shorten the local grant.
        var duration = TimeSpan.FromSeconds(claims.ExpiresAt - claims.IssuedAt - 1);
        var grant = new TrialGrant(trialClock, requestStarted, duration);
        return grant.RemainingMilliseconds > 0 ? new(TrialStatus.Active, grant) : new(TrialStatus.Expired);
    }

    private static bool IsTrialPurchaseUrl(string text, out Uri? purchase) =>
        Uri.TryCreate(text, UriKind.Absolute, out purchase) && purchase.IsWellFormedOriginalString() &&
        purchase.Scheme == Uri.UriSchemeHttps && purchase.AbsolutePath == "/buy" &&
        purchase.UserInfo.Length == 0 && purchase.Query.Length == 0 && purchase.Fragment.Length == 0;

    internal async Task<bool> RefreshAsync(DateTimeOffset now, bool reportFailure = false)
    {
        if (state.Key is null) return false;
        try
        {
            await ActivateAsync(state.Key, now);
            return true;
        }
        catch (LicenseException error) when (error.AllowOffline)
        {
            var validCache = Verify(state.Entitlement, now);
            if (!validCache && reportFailure) throw;
            return validCache;
        }
        catch (LicenseException)
        {
            Save(state with { Entitlement = null });
            if (reportFailure) throw;
            return false;
        }
    }

    internal async Task ActivateAsync(string key, DateTimeOffset now)
    {
        if (!IsSecret(key)) throw new LicenseException("Enter the 43-character license key.");
        if (!File.Exists(path) || state.Key != key) Save(new LicenseState(state.Installation, key, null, TrialSeen: state.TrialSeen));
        using var response = await SendAsync("activate", key);
        if (!response.IsSuccessStatusCode) throw Report(response.StatusCode);
        var reply = await response.Content.ReadFromJsonAsync<ActivationReply>();
        if (!Verify(reply?.Entitlement, now)) throw new LicenseException("The service returned an invalid signed license.");
        var preview = reply!.FirstPreview is { IsValid: true } ? reply.FirstPreview : state.FirstPreview;
        Save(state with { Entitlement = reply.Entitlement, FirstPreview = preview,
            PendingPreview = preview is { OpenedAt: not null } ? null : state.PendingPreview });
    }

    internal async Task DeactivateAsync()
    {
        var key = state.Key;
        if (key is null) return;
        await SyncFirstPreviewAsync();
        using var response = await SendAsync("deactivate", key);
        // A completed transfer or revoked key no longer needs credentials on this PC.
        if (!response.IsSuccessStatusCode && response.StatusCode is not (HttpStatusCode.NotFound or HttpStatusCode.Conflict))
            throw Report(response.StatusCode);
        Save(new LicenseState(state.Installation, null, null, TrialSeen: state.TrialSeen));
    }

    internal void NoteFirstPreviewReady()
    {
        if (!NeedsFirstPreviewNotice) return;
        var version = typeof(LicenseClient).Assembly.GetName().Version!.ToString(3);
        RememberFirstPreview(state with { PendingPreview = new PendingFirstPreview(FirstPreviewNotice.Version, version) });
    }

    internal async Task SyncFirstPreviewAsync()
    {
        var key = state.Key;
        var pending = state.PendingPreview;
        if (key is null || pending is null) return;
        try
        {
            using var response = await SendAsync("first-preview", key, pending);
            if (!response.IsSuccessStatusCode) return;
            var preview = await response.Content.ReadFromJsonAsync<FirstPreviewStatus>();
            if (state.Key == key && state.PendingPreview == pending && preview is { IsValid: true, OpenedAt: not null })
                RememberFirstPreview(state with { FirstPreview = preview, PendingPreview = null });
        }
        catch (Exception error) when (error is LicenseException or HttpRequestException or IOException
            or JsonException or NotSupportedException or OperationCanceledException)
        {
            // Keep the pending report for the next attempt. The activation still works offline.
        }
    }

    private void RememberFirstPreview(LicenseState next)
    {
        try { Save(next); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or CryptographicException)
        {
            // Keep the report or confirmation in memory if local persistence fails.
            state = next;
        }
    }

    private async Task<HttpResponseMessage> SendAsync(string action, string key, PendingFirstPreview? pending = null)
    {
        try
        {
            object request = pending is null
                ? new { licenseKey = key, installationSecret = state.Installation }
                : new { licenseKey = key, installationSecret = state.Installation, pending.NoticeVersion, pending.AppVersion };
            return await http.PostAsJsonAsync("/v1/" + action, request);
        }
        catch (HttpRequestException error) when (error.HttpRequestError != HttpRequestError.SecureConnectionError)
        {
            throw new LicenseException("The license service is unreachable.", true);
        }
        catch (HttpRequestException)
        {
            throw new LicenseException("The license service connection could not be verified.");
        }
        catch (TaskCanceledException)
        {
            throw new LicenseException("The license service did not respond.", true);
        }
    }

    private static LicenseException Report(HttpStatusCode code) => code switch
    {
        HttpStatusCode.Conflict => new("The license is active on another installation."),
        HttpStatusCode.NotFound => new("The license is unavailable or revoked."),
        HttpStatusCode.TooManyRequests => new("The license service is busy. Try again shortly.", true),
        _ when (int)code >= 500 => new("The license service is temporarily unavailable.", true),
        _ => new("The license service rejected the request.")
    };

    private bool Verify(string? token, DateTimeOffset now)
    {
        var claims = VerifySigned<Entitlement>(token);
        var seconds = now.ToUnixTimeSeconds();
        return claims is { Product: "console-capture-studio" } && claims.Installation == TrialDevice.Hash(state.Installation)
            && claims.IssuedAt >= 0 && claims.IssuedAt <= seconds + 300
            && claims.ExpiresAt > seconds && claims.ExpiresAt > claims.IssuedAt
            && claims.ExpiresAt - claims.IssuedAt <= 604800;
    }

    private T? VerifySigned<T>(string? token) where T : class
    {
        if (token is not { Length: > 0 and < 4096 }) return null;
        var parts = token.Split('.');
        if (parts.Length != 2) return null;
        try
        {
            var payload = Decode(parts[0]);
            using var rsa = RSA.Create();
            rsa.ImportFromPem(publicKey);
            return rsa.VerifyData(payload, Decode(parts[1]), HashAlgorithmName.SHA256, RSASignaturePadding.Pss)
                ? JsonSerializer.Deserialize<T>(payload, JsonSerializerOptions.Web) : null;
        }
        catch (Exception error) when (error is CryptographicException or FormatException or JsonException)
        {
            return null;
        }
    }

    private LicenseState ReadState()
    {
        if (File.Exists(path))
        {
            var clear = ProtectedData.Unprotect(File.ReadAllBytes(path), null, DataProtectionScope.CurrentUser);
            var saved = JsonSerializer.Deserialize<LicenseState>(clear, JsonSerializerOptions.Web);
            if (saved is not null && IsSecret(saved.Installation) && (saved.Key is null || IsSecret(saved.Key)))
                return saved.PendingPreview is { NoticeVersion: not FirstPreviewNotice.Version }
                    ? saved with { PendingPreview = null }
                    : saved;
            throw new InvalidDataException("The saved license state is invalid.");
        }
        return new LicenseState(Encode(RandomNumberGenerator.GetBytes(32)), null, null);
    }

    private void Save(LicenseState next)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var encrypted = ProtectedData.Protect(JsonSerializer.SerializeToUtf8Bytes(next, JsonSerializerOptions.Web),
            null, DataProtectionScope.CurrentUser);
        var temporary = path + "." + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllBytes(temporary, encrypted);
            File.Move(temporary, path, true);
            state = next;
        }
        finally { File.Delete(temporary); }
    }

    private static bool IsSecret(string value) => value.Length == 43 &&
        value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');
    private static string Encode(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    private static byte[] Decode(string text) => Convert.FromBase64String(text.Replace('-', '+').Replace('_', '/').PadRight((text.Length + 3) / 4 * 4, '='));

    private sealed record ActivationReply(string? Entitlement, FirstPreviewStatus? FirstPreview);
    private sealed record TrialReply(string Status, string? Entitlement);
    private sealed record TrialEntitlement(string Product, string Device, string Installation, long IssuedAt, long ExpiresAt);
    private sealed record Entitlement(string Product, string Installation, long IssuedAt, long ExpiresAt);
    private sealed record PendingFirstPreview(string NoticeVersion, string AppVersion);
    private sealed record LicenseState(string Installation, string? Key, string? Entitlement,
        FirstPreviewStatus? FirstPreview = null, PendingFirstPreview? PendingPreview = null, bool TrialSeen = false);
}

internal sealed record FirstPreviewStatus(DateTimeOffset? OpenedAt, DateTimeOffset? RefundDeadline)
{
    internal bool IsValid => OpenedAt is { } openedAt
        ? openedAt.Offset == TimeSpan.Zero && openedAt <= DateTimeOffset.MaxValue.AddMinutes(-FirstPreviewNotice.RefundMinutes)
            && RefundDeadline == openedAt.AddMinutes(FirstPreviewNotice.RefundMinutes)
        : RefundDeadline is null;
}

internal sealed class LicenseException(string message, bool allowOffline = false) : Exception(message)
{
    internal bool AllowOffline { get; } = allowOffline;
}

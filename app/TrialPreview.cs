using Microsoft.Web.WebView2.Core;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace ConsoleCaptureStudio;

internal sealed class TrialPreview(Form window, LicenseClient client, TrialAuthorization authorization) : IDisposable
{
    private readonly CancellationTokenSource lifetime = new();
    private readonly System.Windows.Forms.Timer expiration = new() { Interval = 100 };
    private bool pageReady;
    private bool starting;
    private TrialAuthorization status = authorization;

    internal TrialAuthorization? ReturnToActivation { get; private set; }

    internal async Task AttachAsync(CoreWebView2 core, Uri preview)
    {
        await core.AddScriptToExecuteOnDocumentCreatedAsync("globalThis.consoleCaptureTrial = true;");
        if (lifetime.IsCancellationRequested) return;
        core.WebMessageReceived += async (_, args) =>
        {
            if (lifetime.IsCancellationRequested || args.Source != preview.AbsoluteUri) return;
            switch (args.WebMessageAsJson)
            {
                case "\"trial-ready\"":
                    pageReady = true;
                    if (!CloseIfExpired()) PostStatus(core);
                    break;
                case "\"trial-start\"" when pageReady:
                    await StartAsync(core);
                    break;
                case "\"trial-buy\"":
                    if (client.TrialPurchase is { } buy) TrialLinks.Open(window, buy);
                    break;
                case "\"trial-key\"":
                    ExitToActivation(starting ? new(TrialStatus.Unavailable) : status);
                    break;
            }
        };
        expiration.Tick += (_, _) => CloseIfExpired();
        expiration.Start();
    }

    private async Task StartAsync(CoreWebView2 core)
    {
        if (starting || CloseIfExpired()) return;
        if (status.Status == TrialStatus.Ready)
        {
            starting = true;
            var result = await client.CheckTrialAsync(start: true, lifetime.Token);
            starting = false;
            if (lifetime.IsCancellationRequested) return;
            if (result.Status is TrialStatus.Disabled or TrialStatus.Unavailable)
            {
                PostStatus(core, TrialStatus.Unavailable);
                return;
            }
            status = result;
        }
        if (!CloseIfExpired()) PostStatus(core);
    }

    private void PostStatus(CoreWebView2 core, TrialStatus? overrideStatus = null)
    {
        try
        {
            core.PostWebMessageAsJson(JsonSerializer.Serialize(new
            {
                type = "trial-status",
                status = (overrideStatus ?? status.CurrentStatus).ToString().ToLowerInvariant(),
                remainingMilliseconds = status.Grant?.RemainingMilliseconds ?? 0
            }));
        }
        catch (Exception error) when (error is InvalidOperationException or COMException)
        {
            ExitToActivation(status);
        }
    }

    private bool CloseIfExpired()
    {
        if (status.CurrentStatus != TrialStatus.Expired) return false;
        ExitToActivation(new(TrialStatus.Expired));
        return true;
    }

    private void ExitToActivation(TrialAuthorization next)
    {
        ReturnToActivation = next;
        window.Close();
    }

    public void Dispose()
    {
        lifetime.Cancel();
        expiration.Dispose();
        lifetime.Dispose();
    }
}

internal static class TrialLinks
{
    internal static void Open(Form window, Uri uri)
    {
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        }
        catch (Win32Exception)
        {
            MessageBox.Show(window, $"Open {uri.AbsoluteUri} in your browser.", window.Text);
        }
    }
}

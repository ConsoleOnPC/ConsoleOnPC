using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace ConsoleCaptureStudio;

internal sealed class CapturePermissionDiscovery(CoreWebView2 core, Uri entryPage)
{
    private static readonly CoreWebView2PermissionKind[] DevicePermissions =
        [CoreWebView2PermissionKind.Camera, CoreWebView2PermissionKind.Microphone];
    private readonly SemaphoreSlim requests = new(1);
    private TaskCompletionSource? acknowledged;

    internal void Attach() => core.WebMessageReceived += HandleMessage;

    private async void HandleMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (args.Source != entryPage.AbsoluteUri) return;
        string message;
        try { message = args.TryGetWebMessageAsString(); }
        catch (ArgumentException) { return; }

        if (message == "capture-enumeration-done")
        {
            acknowledged?.TrySetResult();
            return;
        }
        if (message != "capture-enumerate") return;

        await requests.WaitAsync();
        var origin = entryPage.GetLeftPart(UriPartial.Authority);
        var permissionsOverridden = false;
        try
        {
            acknowledged = new();
            var existing = await core.Profile.GetNonDefaultPermissionSettingsAsync();
            foreach (var kind in DevicePermissions)
            {
                // Preserve an existing per-origin decision. This reveals labels without opening either device.
                var hasDecision = existing.Any(setting => setting.PermissionKind == kind
                    && setting.PermissionOrigin.TrimEnd('/') == origin);
                if (hasDecision) continue;
                await core.CallDevToolsProtocolMethodAsync("Browser.setPermission", JsonSerializer.Serialize(new
                {
                    origin,
                    permission = new { name = kind == CoreWebView2PermissionKind.Camera ? "camera" : "microphone" },
                    setting = "granted"
                }));
                permissionsOverridden = true;
            }
            SendReady(true);
            await Task.WhenAny(acknowledged.Task, Task.Delay(TimeSpan.FromSeconds(2)));
        }
        catch (Exception error) when (error is COMException or InvalidOperationException)
        {
            SendReady(false);
        }
        finally
        {
            acknowledged = null;
            if (permissionsOverridden)
            {
                try { await core.CallDevToolsProtocolMethodAsync("Browser.resetPermissions", "{}"); }
                catch (Exception error) when (error is COMException or InvalidOperationException) { }
            }
            requests.Release();
        }
    }

    private void SendReady(bool ok)
    {
        try
        {
            if (core.Source == entryPage.AbsoluteUri)
                core.PostWebMessageAsJson(ok
                    ? """{"type":"capture-inputs-ready","ok":true}"""
                    : """{"type":"capture-inputs-ready","ok":false}""");
        }
        catch (Exception error) when (error is COMException or InvalidOperationException) { }
    }
}

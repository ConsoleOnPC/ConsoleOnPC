using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace ConsoleCaptureStudio;

internal sealed class PreviewDownloads(Form owner, CoreWebView2 core, Uri entryPage, bool enabled)
{
    private const ulong ScreenshotLimit = 40UL * 1024 * 1024;
    private const ulong VideoLimit = 64UL * 1024 * 1024;
    private bool saveInProgress;
    private SaveIntent? intent;
    private sealed record SaveIntent(string Kind, string Uri, long Expires);

    internal void Attach()
    {
        core.DownloadStarting += OnDownloadStarting;
        core.WebMessageReceived += OnWebMessage;
        core.NavigationStarting += (_, _) => intent = null;
    }

    private bool IsLocalBlob(string uri)
    {
        var prefix = "blob:" + entryPage.GetLeftPart(UriPartial.Authority) + "/";
        return uri.StartsWith(prefix, StringComparison.Ordinal) &&
            Guid.TryParseExact(uri.AsSpan(prefix.Length), "D", out _);
    }

    internal bool AllowsRepeatDownload(CoreWebView2PermissionRequestedEventArgs args) =>
        args.PermissionKind == CoreWebView2PermissionKind.MultipleAutomaticDownloads &&
        intent is { } pending && pending.Expires > Environment.TickCount64 &&
        !saveInProgress && core.Source == entryPage.AbsoluteUri &&
        Uri.TryCreate(args.Uri, UriKind.Absolute, out var requested) &&
        requested.GetLeftPart(UriPartial.Authority) == entryPage.GetLeftPart(UriPartial.Authority);

    private void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (!enabled || core.Source != entryPage.AbsoluteUri || args.Source != entryPage.AbsoluteUri) return;
        try
        {
            using var document = JsonDocument.Parse(args.WebMessageAsJson);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String ||
                type.GetString() != "creator-save-intent" ||
                !root.TryGetProperty("kind", out var kindValue) || kindValue.ValueKind != JsonValueKind.String ||
                !root.TryGetProperty("uri", out var uriValue) || uriValue.ValueKind != JsonValueKind.String)
                return;
            var kind = kindValue.GetString();
            var uri = uriValue.GetString()!;
            var now = Environment.TickCount64;
            var accepted = kind is "screenshot" or "recording" or "replay" or "report" && IsLocalBlob(uri) &&
                !saveInProgress && (intent is null || intent.Expires <= now);
            if (accepted) intent = new SaveIntent(kind!, uri, now + 5000);
            Notify("creator-save-intent", uri, accepted ? "accepted" : "failed");
        }
        catch (JsonException) { }
    }

    private async void OnDownloadStarting(object? sender, CoreWebView2DownloadStartingEventArgs args)
    {
        var operation = args.DownloadOperation;
        var fromPreview = core.Source == entryPage.AbsoluteUri && IsLocalBlob(operation.Uri);
        var creator = fromPreview && intent?.Uri == operation.Uri ? intent : null;
        if (creator is null)
        {
            args.Cancel = true;
            return;
        }
        intent = null;
        var mime = operation.MimeType.Split(';')[0];
        var kind = creator.Kind;
        var (expectedMime, maxBytes, extension, label, messageType) = kind switch
        {
            "screenshot" => ("image/png", ScreenshotLimit, "png", "Screenshot", "creator-save"),
            "recording" => ("video/webm", VideoLimit, "webm", "Recording", "creator-save"),
            "report" => ("text/plain", 16384UL, "txt", "Support", "support-report-save"),
            _ => ("video/webm", VideoLimit, "webm", "Replay", "replay-save")
        };
        var size = operation.TotalBytesToReceive;
        if (!enabled || saveInProgress || creator.Expires <= Environment.TickCount64 ||
            !string.Equals(mime, expectedMime, StringComparison.OrdinalIgnoreCase) || size is null or <= 0 || size > maxBytes)
        {
            args.Cancel = true;
            if (enabled && fromPreview) Notify(messageType, operation.Uri, "failed");
            return;
        }

        args.Handled = true;
        var deferral = args.GetDeferral();
        saveInProgress = true;
        await Task.Yield();
        try
        {
            if (owner.IsDisposed || owner.Disposing)
            {
                args.Cancel = true;
                return;
            }

            using var dialog = new SaveFileDialog
            {
                Title = kind == "report" ? "Save support report" : "Save " + label.ToLowerInvariant(),
                Filter = extension switch
                {
                    "png" => "PNG image (*.png)|*.png",
                    "txt" => "Text document (*.txt)|*.txt",
                    _ => "WebM video (*.webm)|*.webm"
                },
                DefaultExt = extension,
                FileName = kind == "report" ? "ConsoleOnPC-Support.txt" : $"ConsoleOnPC-{label}-{DateTime.Now:yyyyMMdd-HHmmss}.{extension}",
                CheckPathExists = true,
                OverwritePrompt = true
            };
            if (dialog.ShowDialog(owner) != DialogResult.OK)
            {
                args.Cancel = true;
                Notify(messageType, operation.Uri, "cancelled");
                return;
            }
            if (!string.Equals(Path.GetExtension(dialog.FileName), "." + extension, StringComparison.OrdinalIgnoreCase))
            {
                args.Cancel = true;
                Notify(messageType, operation.Uri, "failed");
                return;
            }

            args.ResultFilePath = dialog.FileName;
            void ReportState(object? changed, object? eventData)
            {
                if (operation.State == CoreWebView2DownloadState.InProgress) return;
                operation.StateChanged -= ReportState;
                Notify(messageType, operation.Uri, operation.State == CoreWebView2DownloadState.Completed ? "saved" : "failed");
            }
            operation.StateChanged += ReportState;
        }
        catch (Exception error) when (error is COMException or InvalidOperationException or ArgumentException)
        {
            args.Cancel = true;
            Notify(messageType, operation.Uri, "failed");
        }
        finally
        {
            saveInProgress = false;
            deferral.Complete();
        }
    }

    private void Notify(string type, string uri, string status)
    {
        try
        {
            if (!owner.IsDisposed && core.Source == entryPage.AbsoluteUri)
                core.PostWebMessageAsJson(JsonSerializer.Serialize(new { type, uri, status }));
        }
        catch (Exception error) when (error is COMException or InvalidOperationException) { }
    }
}

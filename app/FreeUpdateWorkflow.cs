using System.ComponentModel;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using ConsoleCaptureStudio.Updates;

namespace ConsoleCaptureStudio;

internal sealed class FreeUpdateWorkflow
{
    private readonly Form owner;
    private readonly ToolStripMenuItem check = new("Check for updates…");
    private readonly ToolStripMenuItem notice = new() { Visible = false };
    private readonly ToolStripMenuItem cancel = new("Cancel update download") { Visible = false };
    private readonly CancellationTokenSource lifetime = new();
    private readonly FreeUpdateClient? client;
    private readonly string? configurationError;
    private FreeUpdateManifest? offered;
    private CancellationTokenSource? download;
    private bool checking;
    private bool stopped;

    internal FreeUpdateWorkflow(Form owner, MenuStrip menu, ToolStripMenuItem help)
    {
        this.owner = owner;
        try
        {
            var config = FreeUpdateConfiguration.Load(typeof(FreeUpdateWorkflow).Assembly);
            if (config is not null) client = new FreeUpdateClient(config);
        }
        catch (Exception error) when (error is IOException or InvalidDataException or JsonException or ArgumentException
            or CryptographicException)
        {
            configurationError = "This build's update information could not be verified.";
        }
        check.Click += async (_, _) => await CheckAsync(manual: true);
        notice.Click += async (_, _) => await OfferAsync();
        cancel.Click += (_, _) => download?.Cancel();
        help.DropDownItems.Add(check);
        help.DropDownItems.Add(cancel);
        menu.Items.Add(notice);
        if (client is not null)
            owner.Shown += async (_, _) =>
            {
                try
                {
                    await Task.Delay(TimeSpan.FromSeconds(3), lifetime.Token);
                    await CheckAsync(manual: false);
                }
                catch (OperationCanceledException) { }
            };
        owner.FormClosed += (_, _) =>
        {
            stopped = true;
            lifetime.Cancel();
            client?.Dispose();
            lifetime.Dispose();
        };
    }

    private async Task CheckAsync(bool manual)
    {
        if (stopped || checking || download is not null) return;
        if (client is null)
        {
            if (manual) Inform(configurationError ?? "This build has no update feed. Check consoleonpc.com/download-free for releases.");
            return;
        }
        checking = true;
        check.Enabled = false;
        try
        {
            var version = typeof(FreeUpdateWorkflow).Assembly.GetName().Version!;
            offered = await client.CheckAsync(version, lifetime.Token);
            if (stopped) return;
            notice.Visible = offered is not null;
            if (offered is not null) notice.Text = $"Update available · {offered.Version}";
            if (manual && offered is null) Inform("You have the latest available version.");
            if (manual && offered is not null) await OfferAsync();
        }
        catch (Exception error) when (IsUpdateError(error))
        {
            if (manual && !stopped) Inform(UpdateError(error));
        }
        finally
        {
            checking = false;
            if (!stopped) check.Enabled = true;
        }
    }

    private async Task OfferAsync()
    {
        if (client is null || offered is not { } update || stopped || download is not null) return;
        var apply = new TaskDialogButton("Update");
        var later = new TaskDialogButton("Later");
        var choice = TaskDialog.ShowDialog(owner, new TaskDialogPage
        {
            Caption = owner.Text,
            Heading = $"{Program.ProductName} {update.Version} is available",
            Text = string.Join(Environment.NewLine, update.Changes.Select(note => "• " + note))
                + "\n\nYou can keep playing while it downloads. The preview closes when verified setup opens.",
            Buttons = { apply, later },
            DefaultButton = later,
            AllowCancel = true
        });
        if (choice != apply || stopped) return;

        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        download = cancellation;
        cancel.Visible = true;
        check.Enabled = false;
        notice.Enabled = false;
        notice.Text = "Downloading update · 0%";
        DirectoryInfo? folder = null;
        string? installer = null;
        var started = false;
        try
        {
            folder = Directory.CreateTempSubdirectory("ConsoleOnPC-Update-");
            installer = Path.Combine(folder.FullName, $"{Program.ProductName}-{update.Version}-win-x64-setup.exe");
            var progress = new Progress<int>(value =>
            {
                if (!stopped && download == cancellation) notice.Text = $"Downloading update · {value}%";
            });
            await client.DownloadAsync(update, installer, progress, cancellation.Token);
            if (stopped || cancellation.IsCancellationRequested) return;
            notice.Text = "Opening verified setup…";
            File.WriteAllText(installer + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n");
            using (var verified = new FileStream(installer, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                var sha = await SHA256.HashDataAsync(verified, cancellation.Token);
                if (!CryptographicOperations.FixedTimeEquals(sha, Convert.FromHexString(update.Sha256)))
                    throw new InvalidDataException("The verified setup changed before launch.");
                if (stopped || cancellation.IsCancellationRequested) return;
                using var setup = Process.Start(new ProcessStartInfo(installer)
                {
                    UseShellExecute = true,
                    Arguments = $"/UPDATEFROMPID={Environment.ProcessId}"
                }) ?? throw new IOException("Could not start verified setup.");
                started = true;
            }
            owner.Close();
        }
        catch (Exception error) when (IsUpdateError(error))
        {
            if (!stopped && !cancellation.IsCancellationRequested) Inform(UpdateError(error));
        }
        finally
        {
            download = null;
            if (!started && folder is not null)
            {
                try
                {
                    if (installer is not null) File.Delete(installer);
                    folder.Delete();
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            if (!stopped)
            {
                cancel.Visible = false;
                check.Enabled = !checking;
                notice.Enabled = true;
                notice.Text = $"Update available · {update.Version}";
            }
        }
    }

    private static bool IsUpdateError(Exception error) => error is HttpRequestException or IOException
        or InvalidDataException or JsonException or CryptographicException or FormatException
        or OperationCanceledException or Win32Exception or UnauthorizedAccessException;

    private static string UpdateError(Exception error) => error switch
    {
        FreeUpdatePausedException => "Installer downloads are temporarily paused. Keep playing and try again later.",
        HttpRequestException or OperationCanceledException => "Could not reach the update service. Keep playing and try again later.",
        InvalidDataException or CryptographicException or JsonException or FormatException =>
            "The release could not be verified. The update was stopped. You can keep playing.",
        _ => "Windows could not save or open the verified setup. You can keep playing."
    };

    private void Inform(string message) => MessageBox.Show(owner, message, owner.Text, MessageBoxButtons.OK,
        MessageBoxIcon.Information);
}

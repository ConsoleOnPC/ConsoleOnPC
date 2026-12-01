using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ConsoleCaptureStudio;

internal static class Program
{
    internal const string ProductName = "ConsoleOnPC";
    internal static Icon ProductIcon { get; } = LoadProductIcon();

    private static Icon LoadProductIcon()
    {
        using var stream = typeof(Program).Assembly.GetManifestResourceStream("ConsoleOnPC.ico")
            ?? throw new InvalidOperationException("The app icon resource is missing.");
        return new Icon(stream);
    }

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        var output = args.Length == 2 && args[0] is "--self-test" or "--benchmark-4k" ? Path.GetFullPath(args[1]) : null;
        var benchmark = output is not null && args[0] == "--benchmark-4k";
        using var instance = new Mutex(false, @"Local\ConsoleCaptureStudio.License");
        try
        {
            var config = LicenseConfiguration.Load();
            if (config is null)
            {
                Application.Run(new CaptureWindow(output, benchmark, null, null));
                return;
            }
            try { if (!instance.WaitOne(0)) return; }
            catch (AbandonedMutexException) { }
            var statePath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Console Capture Studio", "license.dat");
            var license = new LicenseClient(config, statePath);
            TrialAuthorization? previousTrial = null;
            while (true)
            {
                using var activation = new LicenseWindow(license, output is null, previousTrial);
                var result = activation.ShowDialog();
                if (result == DialogResult.OK)
                {
                    if (output is null && license.NeedsFirstPreviewNotice && !ConfirmFirstPreview()) return;
                    Application.Run(new CaptureWindow(output, benchmark, license, new UpdateClient(config)));
                    return;
                }
                if (result != DialogResult.Retry || activation.Trial is not { } trial) return;
                using var capture = new CaptureWindow(null, false, license, null, trial);
                Application.Run(capture);
                previousTrial = capture.TrialReturn;
                if (previousTrial is null) return;
            }
        }
        catch (Exception error) when (error is IOException or ArgumentException or
            System.Security.Cryptography.CryptographicException or System.Text.Json.JsonException)
        {
            MessageBox.Show("The app could not load its saved activation. Reopen the app or contact order support.",
                ProductName, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static bool ConfirmFirstPreview()
    {
        var open = new TaskDialogButton("Open preview");
        var leave = new TaskDialogButton("Leave unopened");
        var answer = TaskDialog.ShowDialog(new TaskDialogPage
        {
            Caption = ProductName,
            Heading = "Open your preview for the first time?",
            Text = FirstPreviewNotice.Text,
            Buttons = { open, leave },
            DefaultButton = leave,
            AllowCancel = true
        });
        return answer == open;
    }
}

internal sealed class CaptureWindow : Form
{
    private const string Host = "console-capture-studio.local";
    private static readonly Uri Home = new($"https://{Host}/index.html");
    private readonly WebView2 view = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(17, 21, 29) };
    private readonly string? testOutput;
    private readonly bool benchmark;
    private readonly LicenseClient? license;
    private readonly MenuStrip unifiedMenu = new();
    private readonly ToolStripMenuItem setupTutorial = new("Setup tutorial") { Enabled = false };
    private readonly ToolStripMenuItem sharingTutorial = new("Share with a friend") { Enabled = false };
    private readonly System.Windows.Forms.Timer? firstPreviewRetry;
    private readonly TrialPreview? trial;
    private Rectangle previousBounds;
    private FormWindowState previousState;
    private bool fullScreen;

    internal TrialAuthorization? TrialReturn => trial?.ReturnToActivation;

    internal CaptureWindow(string? testOutput, bool benchmark, LicenseClient? license, UpdateClient? updater,
        TrialAuthorization? trialAuthorization = null)
    {
        this.testOutput = testOutput;
        this.benchmark = benchmark;
        this.license = license;
        Text = Program.ProductName;
        Icon = Program.ProductIcon;
        BackColor = view.DefaultBackgroundColor;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(1280, 800);
        MinimumSize = new Size(720, 480);
        if (testOutput is not null) view.Enabled = false;
        Controls.Add(view);
        if (trialAuthorization is not null)
        {
            trial = new TrialPreview(this, license!, trialAuthorization);
            FormClosed += (_, _) => trial.Dispose();
        }
        else if (license is not null)
        {
            var licenseItem = new ToolStripMenuItem("License");
            var release = new ToolStripMenuItem("Deactivate this PC…");
            release.Click += async (_, _) =>
            {
                if (MessageBox.Show(this, "Release the license for use on another installation? This will close the preview.",
                    Text, MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
                release.Enabled = false;
                try
                {
                    await license.DeactivateAsync();
                    Close();
                }
                catch (Exception error) when (error is LicenseException or IOException or System.Security.Cryptography.CryptographicException)
                {
                    MessageBox.Show(this, error is LicenseException ? error.Message : "Could not save the license state.",
                        Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    release.Enabled = true;
                }
            };
            if (testOutput is null && license.FirstPreview is { } preview)
            {
                var refund = new ToolStripMenuItem("Refund window…");
                refund.Click += (_, _) =>
                {
                    var current = license.FirstPreview;
                    var details = current is { OpenedAt: { } opened, RefundDeadline: { } deadline }
                        ? $"Your first preview was confirmed at {opened.ToLocalTime():yyyy-MM-dd HH:mm:ss.fff zzz}.\n"
                            + $"You can send a change-of-mind refund request through {deadline.ToLocalTime():yyyy-MM-dd HH:mm:ss.fff zzz}."
                        : "The app is waiting for the service to confirm your first successful preview. Email order support for help.";
                    MessageBox.Show(this, details + "\n\nYour legal rights still apply.", Text);
                };
                licenseItem.DropDownItems.Add(refund);
                if (preview.OpenedAt is null)
                {
                    firstPreviewRetry = new System.Windows.Forms.Timer { Interval = 30_000 };
                    firstPreviewRetry.Tick += async (_, _) => await SyncFirstPreviewAsync();
                    FormClosed += (_, _) => firstPreviewRetry.Dispose();
                    view.Enabled = false;
                }
            }
            licenseItem.DropDownItems.Add(release);
            unifiedMenu.Items.Add(licenseItem);
        }
        var help = new ToolStripMenuItem("Help");
        setupTutorial.Click += async (_, _) => await OpenPreviewGuideAsync("globalThis.openCaptureSetup?.()");
        sharingTutorial.Click += async (_, _) => await OpenPreviewGuideAsync("globalThis.openConsoleOnPcSharing?.()");
        help.DropDownItems.Add(setupTutorial);
        help.DropDownItems.Add(sharingTutorial);
        if (updater is not null)
        {
            var check = new ToolStripMenuItem("Check for updates…");
            check.Click += async (_, _) =>
            {
                check.Enabled = false;
                try
                {
                    var update = await updater.CheckAsync();
                    if (IsDisposed) return;
                    if (update is null)
                    {
                        MessageBox.Show(this, "No newer release is available.", Text);
                        return;
                    }
                    using var dialog = new SaveFileDialog
                    {
                        Title = $"Save the verified {Program.ProductName} installer for version {update.Version}",
                        FileName = $"{Program.ProductName}-{update.Version}-win-x64-setup.exe",
                        Filter = "Windows installer (*.exe)|*.exe",
                        OverwritePrompt = false
                    };
                    dialog.FileOk += (_, e) =>
                    {
                        if (!File.Exists(dialog.FileName)) return;
                        e.Cancel = true;
                        MessageBox.Show(this, "Choose a filename that does not already exist.", Text);
                    };
                    if (dialog.ShowDialog(this) != DialogResult.OK) return;
                    await updater.DownloadAsync(update, dialog.FileName);
                    if (!IsDisposed) MessageBox.Show(this, "Verified installer saved. Close this app before running it.", Text);
                }
                catch (Exception error) when (error is HttpRequestException or IOException or InvalidDataException or FormatException or
                    System.Text.Json.JsonException or System.Security.Cryptography.CryptographicException or OperationCanceledException)
                {
                    if (!IsDisposed) MessageBox.Show(this, "The update could not be verified or saved. Choose an unused filename or try again.",
                        Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                finally { if (!IsDisposed) check.Enabled = true; }
            };
            help.DropDownItems.Add(check);
        }
        unifiedMenu.Items.Add(help);
        MainMenuStrip = unifiedMenu;
        Controls.Add(unifiedMenu);
        if (testOutput is null && license is null && trial is null)
            _ = new FreeUpdateWorkflow(this, unifiedMenu, help);
        Shown += async (_, _) => await StartAsync();
    }

    private async Task OpenPreviewGuideAsync(string command)
    {
        var core = view.CoreWebView2;
        if (core?.Source != Home.AbsoluteUri || !view.Enabled) return;
        try
        {
            view.Focus();
            await core.ExecuteScriptAsync(command);
        }
        catch (Exception error) when (error is InvalidOperationException or System.Runtime.InteropServices.COMException)
        {
            // The view can close while the menu command is in flight.
        }
    }

    private async Task StartAsync()
    {
        try
        {
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Console Capture Studio", "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
            await view.EnsureCoreWebView2Async(environment);
            var core = view.CoreWebView2;
            core.SetVirtualHostNameToFolderMapping(Host, Path.Combine(AppContext.BaseDirectory, "preview"),
                CoreWebView2HostResourceAccessKind.Deny);
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            var appVersion = typeof(Program).Assembly.GetName().Version!.ToString(3);
            var versionJson = System.Text.Json.JsonSerializer.Serialize(appVersion);
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                $"if (self === top && location.href === '{Home.AbsoluteUri}') globalThis.consoleCaptureAppVersion = {versionJson};");
            core.NavigationStarting += (_, e) => e.Cancel = trial is null ? !IsLocal(e.Uri) : e.Uri != Home.AbsoluteUri;
            core.FrameNavigationStarting += (_, e) => e.Cancel = true;
            core.NewWindowRequested += (_, e) => e.Handled = true;
            new CapturePermissionDiscovery(core, Home).Attach();
            var downloads = new PreviewDownloads(this, core, Home, testOutput is null);
            downloads.Attach();
            core.PermissionRequested += (_, e) =>
            {
                e.SavesInProfile = false;
                // Repeat local downloads still need a pending, one-use save request.
                e.State = downloads.AllowsRepeatDownload(e) ||
                    IsLocal(e.Uri) && e.PermissionKind is CoreWebView2PermissionKind.Camera or CoreWebView2PermissionKind.Microphone
                    ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
            };
            core.ContainsFullScreenElementChanged += (_, _) => SetFullScreen(core.ContainsFullScreenElement);
            core.NavigationCompleted += (_, e) =>
                sharingTutorial.Enabled = setupTutorial.Enabled = e.IsSuccess && core.Source == Home.AbsoluteUri;
            if (testOutput is not null)
            {
                core.NavigationCompleted += async (_, e) =>
                {
                    try
                    {
                        var result = e.IsSuccess
                            ? await core.ExecuteScriptAsync(benchmark ? "benchmark4k()" : "({...selfTest(), setupReport: setupReport()})")
                            : "null";
                        File.WriteAllText(testOutput, result);
                    }
                    finally { Close(); }
                };
            }
            else if (firstPreviewRetry is not null)
            {
                core.NavigationCompleted += async (_, e) =>
                {
                    const string ready = """
                        (() => {
                          const play = document.getElementById('start');
                          return play instanceof HTMLButtonElement && !play.disabled && typeof play.onclick === 'function'
                            && typeof renderer !== 'undefined' && !!renderer && !gl.isContextLost()
                            && typeof navigator.mediaDevices?.getUserMedia === 'function';
                        })()
                        """;
                    var canPlay = false;
                    try
                    {
                        canPlay = e.IsSuccess && core.Source == Home.AbsoluteUri && await core.ExecuteScriptAsync(ready) == "true";
                    }
                    catch (Exception error) when (error is InvalidOperationException or System.Runtime.InteropServices.COMException)
                    {
                        // An interrupted WebView startup is not a successful preview.
                    }
                    if (IsDisposed || Disposing) return;
                    view.Enabled = true;
                    if (!canPlay) return;
                    license!.NoteFirstPreviewReady();
                    await SyncFirstPreviewAsync();
                };
            }
            else if (trial is not null)
            {
                await trial.AttachAsync(core, Home);
                if (IsDisposed || Disposing) return;
            }
            core.Navigate(Home.AbsoluteUri);
        }
        catch (Exception error)
        {
            if (testOutput is not null)
            {
                File.WriteAllText(testOutput, System.Text.Json.JsonSerializer.Serialize(new { pass = false, error = error.Message }));
            }
            else
            {
                MessageBox.Show(this, $"The app could not open. Run the installer again to set up its display component.\n\n{error.Message}",
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            Close();
        }
    }

    private async Task SyncFirstPreviewAsync()
    {
        if (firstPreviewRetry is null || license is null) return;
        firstPreviewRetry.Stop();
        await license.SyncFirstPreviewAsync();
        if (!IsDisposed && !Disposing && license.HasPendingFirstPreview) firstPreviewRetry.Start();
    }

    private void SetFullScreen(bool enabled)
    {
        if (enabled == fullScreen) return;
        fullScreen = enabled;
        unifiedMenu.Visible = !enabled;
        if (enabled)
        {
            var display = Screen.FromControl(this);
            previousState = WindowState;
            previousBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = display.Bounds;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = previousBounds;
            WindowState = previousState;
        }
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (fullScreen && keyData == Keys.Escape)
        {
            _ = view.CoreWebView2.ExecuteScriptAsync("document.exitFullscreen()");
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    private static bool IsLocal(string uri) =>
        Uri.TryCreate(uri, UriKind.Absolute, out var parsed) &&
        parsed.Scheme == Uri.UriSchemeHttps && parsed.Host == Host && parsed.IsDefaultPort;
}

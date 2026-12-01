namespace ConsoleCaptureStudio;

internal sealed class LicenseWindow : Form
{
    private readonly LicenseClient client;
    private readonly TextBox key = new() { Dock = DockStyle.Fill, AccessibleName = "License key", MaxLength = 100 };
    private readonly Label status = new() { Dock = DockStyle.Fill, AutoSize = false, Padding = new Padding(0, 4, 0, 0) };
    private readonly Button paste = new() { Text = "Paste", AutoSize = true, Dock = DockStyle.Fill };
    private readonly Button activate = new() { Text = "Activate", AutoSize = true };
    private readonly Button close = new() { Text = "Close", AutoSize = true, DialogResult = DialogResult.Cancel };
    private readonly TableLayoutPanel form = new() { Dock = DockStyle.Fill };
    private readonly TableLayoutPanel trialPanel = new()
    {
        Dock = DockStyle.Fill, AutoSize = true, ColumnCount = 1, Visible = false
    };
    private readonly Label trialStatus = new() { AutoSize = true, MaximumSize = new Size(490, 0) };
    private readonly Button openTrial = new() { Text = "Set up trial", AutoSize = true };
    private readonly Button checkTrial = new() { Text = "Check trial status", AutoSize = true };
    private readonly Button buy = new() { Text = "Buy app", AutoSize = true };
    private readonly Button recover = new() { Text = "Order and key recovery", AutoSize = true };
    private readonly CancellationTokenSource lifetime = new();
    private readonly System.Windows.Forms.Timer trialExpiry = new() { Interval = 250 };
    private readonly Label checking = new()
    {
        Text = "Checking your activation…", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft
    };
    private bool busy;
    private bool checkingTrial;

    internal TrialAuthorization? Trial { get; private set; }

    internal LicenseWindow(LicenseClient client, bool offerTrial, TrialAuthorization? previousTrial)
    {
        this.client = client;
        var checkSavedKey = client.HasKey && previousTrial is null;
        Text = "Activate " + Program.ProductName;
        Icon = Program.ProductIcon;
        ClientSize = new Size(540, checkSavedKey ? 64 : 190);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        AutoScaleMode = AutoScaleMode.Font;
        MaximizeBox = MinimizeBox = false;
        Padding = new Padding(16);

        form.ColumnCount = 2;
        form.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        form.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        form.RowCount = 5;
        form.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        form.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        form.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        form.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        form.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var instruction = new Label
        {
            Text = "Paste the key from your order page.",
            AutoSize = true,
            Margin = new Padding(3, 0, 3, 10)
        };
        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill, AutoSize = true, FlowDirection = FlowDirection.RightToLeft, WrapContents = false
        };
        buttons.Controls.Add(close);
        buttons.Controls.Add(activate);
        form.Controls.Add(instruction, 0, 0);
        form.SetColumnSpan(instruction, 2);
        form.Controls.Add(key, 0, 1);
        form.Controls.Add(paste, 1, 1);
        form.Controls.Add(status, 0, 2);
        form.SetColumnSpan(status, 2);
        var trialActions = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, WrapContents = false };
        trialActions.Controls.Add(openTrial);
        trialActions.Controls.Add(checkTrial);
        trialActions.Controls.Add(buy);
        trialActions.Controls.Add(recover);
        trialPanel.Controls.Add(trialStatus);
        trialPanel.Controls.Add(trialActions);
        form.Controls.Add(trialPanel, 0, 3);
        form.SetColumnSpan(trialPanel, 2);
        form.Controls.Add(buttons, 0, 4);
        form.SetColumnSpan(buttons, 2);
        Controls.Add(form);
        Controls.Add(checking);

        AcceptButton = activate;
        CancelButton = close;
        form.Visible = !checkSavedKey;
        checking.Visible = checkSavedKey;

        key.TextChanged += (_, _) => UpdateActions();
        paste.Click += (_, _) => PasteKey();
        openTrial.Click += (_, _) =>
        {
            if (Trial?.CurrentStatus is TrialStatus.Ready or TrialStatus.Active)
            {
                DialogResult = DialogResult.Retry;
                Close();
            }
            else RenderTrial();
        };
        checkTrial.Click += async (_, _) => await ProbeTrialAsync();
        buy.Click += (_, _) =>
        {
            if (client.TrialPurchase is { } purchase) TrialLinks.Open(this, purchase);
        };
        recover.Click += (_, _) => TrialLinks.Open(this, client.OrderSupport);
        trialExpiry.Tick += (_, _) =>
        {
            if (Trial?.CurrentStatus == TrialStatus.Expired) RenderTrial();
        };
        activate.Click += async (_, _) =>
        {
            var enteredKey = key.Text.Trim();
            await RunAsync(async () =>
            {
                if (enteredKey.Length == 0) return await client.RefreshAsync(DateTimeOffset.UtcNow, reportFailure: true);
                await client.ActivateAsync(enteredKey, DateTimeOffset.UtcNow);
                return true;
            });
        };
        Shown += async (_, _) =>
        {
            if (checkSavedKey)
            {
                await RunAsync(() => client.RefreshAsync(DateTimeOffset.UtcNow, reportFailure: true));
                if (DialogResult == DialogResult.OK || IsDisposed || !Visible || !client.HasSeenTrial) return;
            }
            key.Focus();
            if (!offerTrial) return;
            if (previousTrial is null || previousTrial.Status == TrialStatus.Unavailable) await ProbeTrialAsync();
            else
            {
                Trial = previousTrial;
                RenderTrial();
            }
        };
        UpdateActions();
    }

    private void PasteKey()
    {
        key.Focus();
        key.SelectAll();
        try { key.Paste(); }
        catch (System.Runtime.InteropServices.ExternalException)
        {
            status.Text = "Couldn’t paste. Copy the key from your order page and try again.";
        }
    }

    private void UpdateActions()
    {
        var hasInput = !string.IsNullOrWhiteSpace(key.Text);
        activate.Text = !hasInput && client.HasKey ? "Try again" : "Activate";
        activate.Enabled = !busy && (hasInput || client.HasKey);
        key.Enabled = paste.Enabled = close.Enabled = ControlBox = !busy;
        trialPanel.Enabled = !busy;
    }

    private void RenderTrial()
    {
        var current = Trial?.CurrentStatus;
        trialStatus.Text = current switch
        {
            TrialStatus.Ready => "Try your capture setup for 30 minutes. No card or automatic charge.",
            TrialStatus.Active => "Your trial is running. Closing the app or stopping the picture does not pause it.",
            TrialStatus.Expired => "Your 30-minute trial has ended. Buy the app or activate it with a key from your order.",
            _ => checkingTrial ? "Checking your trial status…" : "Couldn’t check your trial. Connect to the internet and try again."
        };
        openTrial.Text = current == TrialStatus.Active ? "Resume trial" : "Set up trial";
        openTrial.Visible = current is TrialStatus.Ready or TrialStatus.Active;
        buy.Visible = recover.Visible = current is TrialStatus.Ready or TrialStatus.Active or TrialStatus.Expired;
        checkTrial.Visible = current == TrialStatus.Unavailable;
        checkTrial.Enabled = !checkingTrial;
        if (current == TrialStatus.Active) trialExpiry.Start();
        else trialExpiry.Stop();
        if (!trialPanel.Visible) ClientSize = new Size(540, 275);
        trialPanel.Show();
    }

    private async Task ProbeTrialAsync()
    {
        checkingTrial = true;
        if (client.CanShowTrialRetry)
        {
            Trial = new(TrialStatus.Unavailable);
            RenderTrial();
        }
        var authorization = await client.CheckTrialAsync(start: false, lifetime.Token);
        checkingTrial = false;
        if (lifetime.IsCancellationRequested || IsDisposed || !Visible) return;
        if (authorization.Status == TrialStatus.Disabled)
        {
            if (trialPanel.Visible)
            {
                trialPanel.Hide();
                ClientSize = new Size(540, 190);
            }
            return;
        }
        if (authorization.Status == TrialStatus.Unavailable && !client.CanShowTrialRetry) return;
        Trial = authorization;
        RenderTrial();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !IsDisposed)
        {
            lifetime.Cancel();
            lifetime.Dispose();
            trialExpiry.Dispose();
        }
        base.Dispose(disposing);
    }

    private async Task RunAsync(Func<Task<bool>> operation)
    {
        busy = true;
        UpdateActions();
        status.Text = "Checking your key…";
        var message = "Couldn’t confirm your activation. Check your internet connection and try again, or paste the key from your order page.";
        try
        {
            if (await operation())
            {
                DialogResult = DialogResult.OK;
                Close();
                return;
            }
        }
        catch (LicenseException error) when (error.AllowOffline)
        {
            message = error.Message == "The license service is unreachable."
                ? "Couldn’t reach the license service. Check your internet connection and try again."
                : error.Message;
        }
        catch (LicenseException error)
        {
            message = error.Message switch
            {
                "The license is active on another installation." =>
                    "This key is active on another PC. Deactivate it there and try again.",
                "The license is unavailable or revoked." =>
                    "This key is unavailable or revoked. Check your order page or contact order support.",
                _ => "Couldn’t activate. Check the key on your order page and try again."
            };
        }
        catch (Exception error) when (error is IOException or System.Security.Cryptography.CryptographicException or System.Text.Json.JsonException)
        {
            message = "Couldn’t read or save your activation. Please try again.";
        }
        finally
        {
            busy = false;
            if (!IsDisposed) UpdateActions();
        }

        if (IsDisposed) return;
        checking.Hide();
        if (!form.Visible)
        {
            ClientSize = new Size(540, 190);
            form.Show();
        }
        status.Text = message;
        key.Focus();
    }
}

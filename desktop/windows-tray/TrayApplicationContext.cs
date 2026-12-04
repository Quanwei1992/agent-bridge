using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using FormsTimer = System.Windows.Forms.Timer;

namespace AgentBridgeTray
{
    /// <summary>
    /// Tray-only application context. All Windows Forms objects stay on the UI
    /// thread; supervisor/health callbacks are queued and drained by a UI timer
    /// after Application.Run starts the message loop.
    /// </summary>
    public sealed class TrayApplicationContext : ApplicationContext
    {
        private readonly NotifyIcon _notifyIcon;
        private readonly Icon _trayIcon;
        private readonly ContextMenuStrip _menu;
        private readonly ToolStripMenuItem _openUi;
        private readonly ToolStripMenuItem _status;
        private readonly ToolStripMenuItem _start;
        private readonly ToolStripMenuItem _stop;
        private readonly ToolStripMenuItem _restart;
        private readonly ToolStripMenuItem _autoStart;
        private readonly ToolStripMenuItem _settingsItem;
        private readonly ToolStripMenuItem _lastErrorItem;
        private readonly ToolStripMenuItem _exitItem;
        private readonly BridgeSupervisor _supervisor = new BridgeSupervisor();
        private readonly ConcurrentQueue<Action> _pending = new ConcurrentQueue<Action>();
        private readonly FormsTimer _uiTimer;
        private readonly bool _silent;
        private RegisteredWaitHandle? _openUiWait;

        private TraySettings _settings;
        private HealthMonitor? _health;
        private BridgeReadyInfo? _ready;
        private string? _lastError;
        private bool _startRequested = true;
        private bool _openUiOnReady;
        private bool _trayDisposed;
        private bool _disposed;
        private bool _exiting;

        public TrayApplicationContext(
            TraySettings settings,
            bool silent,
            bool openUiOnReady = false,
            EventWaitHandle? openUiRequest = null)
        {
            _settings = settings;
            _silent = silent;
            _openUiOnReady = openUiOnReady;

            if (openUiRequest != null)
            {
                try
                {
                    _openUiWait = ThreadPool.RegisterWaitForSingleObject(
                        openUiRequest,
                        (_, timedOut) =>
                        {
                            if (!timedOut)
                            {
                                Post(RequestOpenUi);
                            }
                        },
                        null,
                        Timeout.Infinite,
                        executeOnlyOnce: false);
                }
                catch
                {
                    // Repeat-launch UI opening is best effort; the tray still runs.
                    _openUiWait = null;
                }
            }

            _openUi = new ToolStripMenuItem("Open UI", null, (_, _) => OpenUi());
            _openUi.Enabled = false;
            _status = new ToolStripMenuItem("Status: starting") { Enabled = false };
            _start = new ToolStripMenuItem("Start", null, (_, _) => StartBridge());
            _stop = new ToolStripMenuItem("Stop", null, (_, _) => StopBridge());
            _stop.Enabled = false;
            _restart = new ToolStripMenuItem("Restart", null, (_, _) => RestartBridge());
            _restart.Enabled = false;
            _autoStart = new ToolStripMenuItem("Start at login")
            {
                CheckOnClick = false,
                Checked = Autostart.IsEnabled(),
            };
            _autoStart.Click += (_, _) => ToggleAutostart();
            _settingsItem = new ToolStripMenuItem("Settings...", null, (_, _) => ShowSettings());
            _lastErrorItem = new ToolStripMenuItem("Last error...", null, (_, _) => ShowLastError())
            {
                Enabled = false,
            };
            _exitItem = new ToolStripMenuItem("Exit", null, (_, _) => ExitApplication());

            _menu = new ContextMenuStrip();
            _menu.Items.AddRange(new ToolStripItem[]
            {
                _openUi,
                _status,
                new ToolStripSeparator(),
                _start,
                _stop,
                _restart,
                new ToolStripSeparator(),
                _autoStart,
                _settingsItem,
                _lastErrorItem,
                new ToolStripSeparator(),
                _exitItem,
            });

            _trayIcon = TrayIconFactory.Create();
            _notifyIcon = new NotifyIcon
            {
                Icon = _trayIcon,
                Text = "Agent Bridge: starting",
                Visible = true,
                ContextMenuStrip = _menu,
            };
            _notifyIcon.DoubleClick += (_, _) => OpenUi();

            _supervisor.StateChanged += (_, args) => Post(() => OnStateChanged(args));
            _supervisor.Ready += (_, args) => Post(() => OnReady(args.Info));
            _supervisor.Failed += (_, args) => Post(() => OnFailed(args.Message));

            SetStatus("starting");

            // Start the bridge only after the Windows Forms message loop is
            // running. The timer also drains supervisor/health callbacks, so the
            // context does not depend on a synchronization context captured
            // before Application.Run.
            _uiTimer = new FormsTimer { Interval = 50 };
            _uiTimer.Tick += (_, _) => Pump();
            _uiTimer.Start();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && !_disposed)
            {
                _disposed = true;
                _uiTimer.Stop();
                _uiTimer.Dispose();
                DisposeOpenUiWait();
                DisposeHealth();
                DisposeTray();
                _supervisor.Dispose();
            }

            base.Dispose(disposing);
        }

        private void StartBridge()
        {
            _startRequested = false;
            if (_exiting)
            {
                return;
            }

            _ = StartBridgeAsync();
        }

        private void StopBridge()
        {
            if (_exiting)
            {
                return;
            }

            _ = StopBridgeAsync();
        }

        private void RestartBridge()
        {
            if (_exiting)
            {
                return;
            }

            // A user-initiated restart produces a new per-start UI token, so open
            // the UI again once the new ready line arrives.
            _openUiOnReady = true;
            _ = RestartBridgeAsync();
        }

        private async Task StartBridgeAsync()
        {
            try
            {
                await _supervisor.StartAsync(CreateOptions()).ConfigureAwait(false);
            }
            catch
            {
                // BridgeSupervisor reports failures through events.
            }
        }

        private async Task StopBridgeAsync()
        {
            try
            {
                await _supervisor.StopAsync().ConfigureAwait(false);
            }
            catch
            {
                // BridgeSupervisor reports failures through events.
            }
        }

        private async Task RestartBridgeAsync()
        {
            try
            {
                await _supervisor.RestartAsync(CreateOptions()).ConfigureAwait(false);
            }
            catch
            {
                // BridgeSupervisor reports failures through events.
            }
        }

        private BridgeLaunchOptions CreateOptions()
        {
            return new BridgeLaunchOptions
            {
                NodePath = _settings.NodePath,
                BridgeEntry = _settings.BridgeEntry,
                DataHome = _settings.DataHome,
            };
        }

        private void OnStateChanged(BridgeStateChangedEventArgs args)
        {
            if (_disposed)
            {
                return;
            }

            switch (args.State)
            {
                case BridgeState.Starting:
                    _start.Enabled = false;
                    _stop.Enabled = false;
                    _restart.Enabled = false;
                    _openUi.Enabled = false;
                    SetStatus("starting");
                    break;
                case BridgeState.Running:
                    _start.Enabled = false;
                    _stop.Enabled = true;
                    _restart.Enabled = true;
                    _openUi.Enabled = _ready != null && _ready.UiUrl.Length > 0;
                    SetStatus("running");
                    if (!_silent)
                    {
                        ShowBalloon("Agent Bridge is running. Open the tray menu to open the UI.", ToolTipIcon.Info);
                    }
                    break;
                case BridgeState.Stopping:
                    _start.Enabled = false;
                    _stop.Enabled = false;
                    _restart.Enabled = false;
                    _openUi.Enabled = false;
                    SetStatus("stopping");
                    break;
                case BridgeState.Stopped:
                    _start.Enabled = true;
                    _stop.Enabled = false;
                    _restart.Enabled = false;
                    _openUi.Enabled = false;
                    _ready = null;
                    DisposeHealth();
                    SetStatus("stopped");
                    break;
                case BridgeState.Failed:
                    _start.Enabled = true;
                    _stop.Enabled = false;
                    _restart.Enabled = true;
                    _openUi.Enabled = false;
                    _ready = null;
                    DisposeHealth();
                    SetStatus("failed");
                    break;
            }
        }

        private void OnReady(BridgeReadyInfo info)
        {
            if (_disposed)
            {
                return;
            }

            _ready = info;
            _openUi.Enabled = info.UiUrl.Length > 0;
            DisposeHealth();
            _health = new HealthMonitor(info.HealthUrl, snapshot => Post(() => OnHealth(snapshot)));
            SetStatus("running" + TunnelSuffix(info.TunnelState));
            TryOpenRequestedUi();
        }

        private void OnHealth(HealthSnapshot snapshot)
        {
            if (_disposed || _supervisor.State != BridgeState.Running)
            {
                return;
            }

            if (snapshot.Reachable)
            {
                SetStatus("running" + TunnelSuffix(snapshot.TunnelState));
            }
            else
            {
                SetStatus("running (health unreachable)");
            }
        }

        private void OnFailed(string message)
        {
            if (_disposed)
            {
                return;
            }

            _lastError = message;
            _lastErrorItem.Enabled = true;
            _openUi.Enabled = false;
            _ready = null;
            DisposeHealth();
            SetStatus("failed");
            ShowBalloon("Agent Bridge failed to start. Open the tray menu for details.", ToolTipIcon.Warning);
        }

        private void SetStatus(string status)
        {
            var label = "Status: " + status;
            _status.Text = label;
            _notifyIcon.Text = Truncate("Agent Bridge: " + status, 63);
        }

        private void RequestOpenUi()
        {
            if (_disposed || _exiting)
            {
                return;
            }

            _openUiOnReady = true;
            TryOpenRequestedUi();
        }

        private void TryOpenRequestedUi()
        {
            if (!_openUiOnReady || _disposed || _exiting)
            {
                return;
            }

            var info = _ready;
            if (info == null || info.UiUrl.Length == 0 || _supervisor.State != BridgeState.Running)
            {
                // Defer until the bridge reports a ready line with a UI URL.
                return;
            }

            _openUiOnReady = false;
            OpenUi();
        }

        private void OpenUi()
        {
            var info = _ready;
            if (info == null || info.UiUrl.Length == 0)
            {
                MessageBox.Show(
                    "The local UI is not available. Start Agent Bridge and try again.",
                    "Agent Bridge",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                return;
            }

            if (!ControlProtocol.TryValidateUiUrl(info.UiUrl, out var uri) || uri == null)
            {
                MessageBox.Show(
                    "The local UI URL reported by Agent Bridge is not valid.",
                    "Agent Bridge",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = uri.AbsoluteUri,
                    UseShellExecute = true,
                });
            }
            catch
            {
                MessageBox.Show(
                    "The default browser could not be opened.",
                    "Agent Bridge",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private void ShowLastError()
        {
            MessageBox.Show(
                string.IsNullOrWhiteSpace(_lastError) ? "No error has been recorded." : _lastError,
                "Agent Bridge",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }

        private void ShowSettings()
        {
            using (var form = new SettingsForm(_settings))
            {
                if (form.ShowDialog() != DialogResult.OK)
                {
                    return;
                }

                var next = form.Settings;
                try
                {
                    next.Save();
                }
                catch
                {
                    MessageBox.Show(
                        "The tray settings could not be saved.",
                        "Agent Bridge",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning);
                    return;
                }

                _settings = next;
                _ = RestartBridgeAsync();
            }
        }

        private void ToggleAutostart()
        {
            var next = !_autoStart.Checked;
            try
            {
                Autostart.SetEnabled(next);
                _autoStart.Checked = next;
            }
            catch
            {
                MessageBox.Show(
                    "The login startup setting could not be changed.",
                    "Agent Bridge",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private void ExitApplication()
        {
            if (_exiting)
            {
                return;
            }

            _exiting = true;
            _start.Enabled = false;
            _stop.Enabled = false;
            _restart.Enabled = false;
            _openUi.Enabled = false;
            _settingsItem.Enabled = false;
            _exitItem.Enabled = false;
            DisposeHealth();
            _notifyIcon.Visible = false;
            SetStatus("stopping");

            _ = ExitApplicationAsync();
        }

        private async Task ExitApplicationAsync()
        {
            try
            {
                await _supervisor.StopAsync(5_000).ConfigureAwait(false);
            }
            catch
            {
                // Best effort; Dispose closes the job object.
            }

            Post(() =>
            {
                DisposeTray();
                ExitThread();
            });
        }

        private void DisposeOpenUiWait()
        {
            var wait = _openUiWait;
            _openUiWait = null;
            if (wait != null)
            {
                try
                {
                    wait.Unregister(null);
                }
                catch
                {
                    // The wait may already have completed during shutdown.
                }
            }
        }

        private void DisposeHealth()
        {
            if (_health != null)
            {
                _health.Dispose();
                _health = null;
            }
        }

        private void DisposeTray()
        {
            if (_trayDisposed)
            {
                return;
            }

            _trayDisposed = true;
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _trayIcon.Dispose();
        }

        private void ShowBalloon(string message, ToolTipIcon icon)
        {
            if (_trayDisposed)
            {
                return;
            }

            try
            {
                _notifyIcon.ShowBalloonTip(3_000, "Agent Bridge", message, icon);
            }
            catch
            {
                // Balloons are best effort.
            }
        }

        private void Post(Action action)
        {
            if (_disposed)
            {
                return;
            }

            _pending.Enqueue(action);
        }

        private void Pump()
        {
            if (_disposed)
            {
                return;
            }

            if (_startRequested)
            {
                _startRequested = false;
                if (!_exiting)
                {
                    StartBridge();
                }
            }

            for (var index = 0; index < 100; index++)
            {
                if (!_pending.TryDequeue(out var action))
                {
                    break;
                }

                try
                {
                    action();
                }
                catch
                {
                    // UI callbacks must not take down the message loop.
                }
            }
        }

        private static string TunnelSuffix(string? state)
        {
            return string.IsNullOrWhiteSpace(state) ? string.Empty : " (tunnel: " + state + ")";
        }

        private static string Truncate(string value, int maxLength)
        {
            if (value.Length <= maxLength)
            {
                return value;
            }

            return value.Substring(0, maxLength - 1) + "…";
        }
    }
}

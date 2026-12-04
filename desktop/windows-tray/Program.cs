using System;
using System.Threading;
using System.Windows.Forms;

namespace AgentBridgeTray
{
    internal static class Program
    {
        private const string MutexName = @"Local\AgentBridgeTray";

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            var commandLine = TrayCommandLine.Parse(args);

            using (var mutex = new Mutex(true, MutexName, out var createdNew))
            {
                if (!createdNew)
                {
                    if (commandLine.OpenUi && TrySignalOpenUi())
                    {
                        return;
                    }

                    MessageBox.Show(
                        "Agent Bridge Tray is already running.",
                        "Agent Bridge",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return;
                }

                EventWaitHandle? openUiRequest = null;
                try
                {
                    openUiRequest = new EventWaitHandle(
                        false,
                        EventResetMode.AutoReset,
                        TrayCommandLine.OpenUiEventName);
                }
                catch
                {
                    // A second instance falls back to the already-running message
                    // when the named event is unavailable.
                    openUiRequest = null;
                }

                using (openUiRequest)
                {
                    var settings = TraySettings.Load();
                    if (!settings.IsRunnable)
                    {
                        using (var form = new SettingsForm(settings))
                        {
                            if (form.ShowDialog() != DialogResult.OK)
                            {
                                return;
                            }

                            settings = form.Settings;
                            try
                            {
                                settings.Save();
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
                        }
                    }

                    using (var context = new TrayApplicationContext(
                        settings,
                        commandLine.Silent,
                        commandLine.OpenUi,
                        openUiRequest))
                    {
                        Application.Run(context);
                    }
                }

                mutex.ReleaseMutex();
            }
        }

        private static bool TrySignalOpenUi()
        {
            try
            {
                using (var handle = EventWaitHandle.OpenExisting(TrayCommandLine.OpenUiEventName))
                {
                    handle.Set();
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }
    }
}

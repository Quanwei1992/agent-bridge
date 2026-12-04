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

            using (var mutex = new Mutex(true, MutexName, out var createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show(
                        "Agent Bridge Tray is already running.",
                        "Agent Bridge",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return;
                }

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

                var silent = Array.IndexOf(args, "--autostart") >= 0;
                using (var context = new TrayApplicationContext(settings, silent))
                {
                    Application.Run(context);
                }

                mutex.ReleaseMutex();
            }
        }
    }
}

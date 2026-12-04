using System;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AgentBridgeTray
{
    /// <summary>
    /// Per-user Windows startup registration. HKCU requires no administrator
    /// rights and keeps the tray registration separate for each user.
    /// </summary>
    public static class Autostart
    {
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string ValueName = "AgentBridgeTray";

        public static bool IsEnabled()
        {
            return IsEnabled(Application.ExecutablePath);
        }

        public static void SetEnabled(bool enabled)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(RunKeyPath))
            {
                if (key == null)
                {
                    throw new InvalidOperationException("Could not open the current-user startup registry key.");
                }

                if (enabled)
                {
                    key.SetValue(ValueName, BuildCommand(Application.ExecutablePath), RegistryValueKind.String);
                }
                else
                {
                    key.DeleteValue(ValueName, false);
                }
            }
        }

        public static string BuildCommand(string executablePath)
        {
            if (string.IsNullOrWhiteSpace(executablePath))
            {
                throw new ArgumentException("Executable path is required.", nameof(executablePath));
            }

            return "\"" + executablePath + "\" --autostart";
        }

        internal static bool IsEnabled(string executablePath)
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    var value = key == null ? null : key.GetValue(ValueName) as string;
                    if (value == null || value.Trim().Length == 0)
                    {
                        return false;
                    }

                    return string.Equals(
                        value.Trim(),
                        BuildCommand(executablePath).Trim(),
                        StringComparison.OrdinalIgnoreCase);
                }
            }
            catch
            {
                return false;
            }
        }
    }
}

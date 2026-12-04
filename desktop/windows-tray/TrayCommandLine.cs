using System;

namespace AgentBridgeTray
{
    /// <summary>
    /// Parsed tray command-line switches. The UI URL/token never appears here;
    /// it is only delivered through the control-stdio ready line.
    /// </summary>
    public sealed class TrayCommandLine
    {
        public const string AutostartSwitch = "--autostart";
        public const string OpenUiSwitch = "--open-ui";

        /// <summary>
        /// Named auto-reset event used by a second instance to ask the running
        /// instance to open the UI. Scoped to the current user session.
        /// </summary>
        public const string OpenUiEventName = @"Local\AgentBridgeTray.OpenUi";

        public TrayCommandLine(bool silent, bool openUi)
        {
            Silent = silent;
            OpenUi = openUi;
        }

        public bool Silent { get; }

        public bool OpenUi { get; }

        public static TrayCommandLine Parse(string[]? args)
        {
            var silent = false;
            var openUi = false;

            if (args != null)
            {
                foreach (var raw in args)
                {
                    if (raw == null)
                    {
                        continue;
                    }

                    var arg = raw.Trim();
                    if (string.Equals(arg, AutostartSwitch, StringComparison.OrdinalIgnoreCase))
                    {
                        silent = true;
                    }
                    else if (string.Equals(arg, OpenUiSwitch, StringComparison.OrdinalIgnoreCase))
                    {
                        openUi = true;
                    }
                }
            }

            return new TrayCommandLine(silent, openUi);
        }
    }
}

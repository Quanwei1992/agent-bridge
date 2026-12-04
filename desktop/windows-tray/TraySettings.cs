using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace AgentBridgeTray
{
    /// <summary>
    /// Tray-local settings. This file contains executable paths and an optional
    /// data-home override only; it must never contain the per-start UI token.
    /// </summary>
    public sealed class TraySettings
    {
        public string NodePath { get; set; } = string.Empty;

        public string BridgeEntry { get; set; } = string.Empty;

        public string DataHome { get; set; } = string.Empty;

        public static string SettingsDirectory
        {
            get
            {
                var overrideDirectory = Environment.GetEnvironmentVariable("AGENT_BRIDGE_TRAY_HOME");
                if (!string.IsNullOrWhiteSpace(overrideDirectory))
                {
                    return overrideDirectory;
                }

                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "AgentBridgeTray");
            }
        }

        public static string SettingsFile
        {
            get { return Path.Combine(SettingsDirectory, "settings.ini"); }
        }

        public bool IsRunnable
        {
            get
            {
                return !string.IsNullOrWhiteSpace(NodePath)
                    && string.Equals(Path.GetExtension(NodePath), ".exe", StringComparison.OrdinalIgnoreCase)
                    && File.Exists(NodePath)
                    && !string.IsNullOrWhiteSpace(BridgeEntry)
                    && File.Exists(BridgeEntry);
            }
        }

        public TraySettings Clone()
        {
            return new TraySettings
            {
                NodePath = NodePath,
                BridgeEntry = BridgeEntry,
                DataHome = DataHome,
            };
        }

        public static TraySettings Load()
        {
            var settings = new TraySettings();
            try
            {
                if (File.Exists(SettingsFile))
                {
                    settings = Parse(File.ReadAllText(SettingsFile, Encoding.UTF8));
                }
            }
            catch
            {
                // A corrupt/inaccessible settings file must not prevent startup;
                // auto-detection and the settings dialog remain available.
            }

            settings.ApplyAutoDetect();
            return settings;
        }

        public void Save()
        {
            Directory.CreateDirectory(SettingsDirectory);
            File.WriteAllText(SettingsFile, ToIni(), new UTF8Encoding(false));
        }

        public static TraySettings Parse(string text)
        {
            var settings = new TraySettings();
            var lines = (text ?? string.Empty).Split('\n');
            foreach (var rawLine in lines)
            {
                var line = rawLine.TrimEnd('\r');
                if (line.Length == 0 || line.StartsWith("#", StringComparison.Ordinal) || line.StartsWith(";", StringComparison.Ordinal))
                {
                    continue;
                }

                var separator = line.IndexOf('=');
                if (separator <= 0)
                {
                    continue;
                }

                var key = line.Substring(0, separator).Trim();
                var value = line.Substring(separator + 1).Trim();
                if (string.Equals(key, "node", StringComparison.OrdinalIgnoreCase))
                {
                    settings.NodePath = value;
                }
                else if (string.Equals(key, "entry", StringComparison.OrdinalIgnoreCase))
                {
                    settings.BridgeEntry = value;
                }
                else if (string.Equals(key, "dataHome", StringComparison.OrdinalIgnoreCase))
                {
                    settings.DataHome = value;
                }
            }

            return settings;
        }

        public string ToIni()
        {
            return string.Format(
                "node={0}{1}entry={2}{1}dataHome={3}{1}",
                SingleLine(NodePath),
                Environment.NewLine,
                SingleLine(BridgeEntry),
                SingleLine(DataHome));
        }

        public void ApplyAutoDetect()
        {
            if (string.IsNullOrWhiteSpace(NodePath))
            {
                NodePath = FindNodePath() ?? string.Empty;
            }

            if (string.IsNullOrWhiteSpace(BridgeEntry))
            {
                BridgeEntry = FindBridgeEntry() ?? string.Empty;
            }
        }

        /// <summary>
        /// Location of the Node.js runtime shipped next to the tray executable by
        /// the installer. System-wide Node installations are considered only
        /// after this path.
        /// </summary>
        public static string BundledNodePath(string baseDirectory)
        {
            if (baseDirectory == null)
            {
                throw new ArgumentNullException(nameof(baseDirectory));
            }

            return Path.Combine(baseDirectory, "bridge", "node.exe");
        }

        public static string? FindNodePath()
        {
            return FindNodePath(null);
        }

        public static string? FindNodePath(string? baseDirectory)
        {
            var environment = Environment.GetEnvironmentVariable("NODE_EXE");
            if (IsNodeExecutable(environment))
            {
                return environment;
            }

            var root = string.IsNullOrWhiteSpace(baseDirectory)
                ? AppDomain.CurrentDomain.BaseDirectory
                : baseDirectory!;
            var bundled = BundledNodePath(root);
            if (IsNodeExecutable(bundled))
            {
                return bundled;
            }

            var candidates = new List<string>();
            AddProgramFilesCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles));
            AddProgramFilesCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86));

            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrWhiteSpace(localAppData))
            {
                candidates.Add(Path.Combine(localAppData, "Programs", "nodejs", "node.exe"));
            }

            var path = Environment.GetEnvironmentVariable("PATH");
            if (!string.IsNullOrEmpty(path))
            {
                foreach (var segment in path.Split(Path.PathSeparator))
                {
                    var directory = segment.Trim().Trim('"');
                    if (directory.Length > 0)
                    {
                        candidates.Add(Path.Combine(directory, "node.exe"));
                    }
                }
            }

            foreach (var candidate in candidates)
            {
                if (IsNodeExecutable(candidate))
                {
                    return candidate;
                }
            }

            return null;
        }

        public static string? FindBridgeEntry()
        {
            var configured = Environment.GetEnvironmentVariable("AGENT_BRIDGE_ENTRY");
            if (IsBridgeEntry(configured))
            {
                return configured;
            }

            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            if (!string.IsNullOrWhiteSpace(appData))
            {
                var globalEntry = Path.Combine(
                    appData,
                    "npm",
                    "node_modules",
                    "agent-bridge",
                    "dist",
                    "index.js");
                if (File.Exists(globalEntry))
                {
                    return globalEntry;
                }
            }

            var baseDirectory = AppDomain.CurrentDomain.BaseDirectory;
            var bundled = Path.Combine(baseDirectory, "bridge", "dist", "index.js");
            if (File.Exists(bundled))
            {
                return bundled;
            }

            var direct = Path.Combine(baseDirectory, "dist", "index.js");
            if (File.Exists(direct))
            {
                return direct;
            }

            var directory = new DirectoryInfo(baseDirectory);
            for (var depth = 0; depth < 8 && directory != null; depth++)
            {
                var candidate = Path.Combine(directory.FullName, "dist", "index.js");
                if (File.Exists(candidate) && IsAgentBridgeRoot(directory.FullName))
                {
                    return candidate;
                }

                directory = directory.Parent;
            }

            return null;
        }

        private static void AddProgramFilesCandidate(ICollection<string> candidates, string programFiles)
        {
            if (!string.IsNullOrWhiteSpace(programFiles))
            {
                candidates.Add(Path.Combine(programFiles, "nodejs", "node.exe"));
            }
        }

        private static bool IsNodeExecutable(string? value)
        {
            return !string.IsNullOrWhiteSpace(value)
                && string.Equals(Path.GetExtension(value), ".exe", StringComparison.OrdinalIgnoreCase)
                && File.Exists(value);
        }

        private static bool IsBridgeEntry(string? value)
        {
            return !string.IsNullOrWhiteSpace(value) && File.Exists(value);
        }

        private static bool IsAgentBridgeRoot(string directory)
        {
            var packageJson = Path.Combine(directory, "package.json");
            if (!File.Exists(packageJson))
            {
                return false;
            }

            try
            {
                return File.ReadAllText(packageJson, Encoding.UTF8)
                    .IndexOf("\"agent-bridge\"", StringComparison.Ordinal) >= 0;
            }
            catch
            {
                return false;
            }
        }

        private static string SingleLine(string value)
        {
            return (value ?? string.Empty).Replace("\r", string.Empty).Replace("\n", string.Empty);
        }
    }
}

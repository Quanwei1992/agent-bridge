using System;
using System.IO;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AgentBridgeTray.Tests
{
    [TestClass]
    public sealed class TraySettingsTests
    {
        [TestMethod]
        public void ParsesAndRoundTripsSettings()
        {
            const string text = "# tray settings\r\nnode=C:\\Program Files\\nodejs\\node.exe\r\nentry=C:\\bridge\\dist\\index.js\r\ndataHome=C:\\data=bridge\r\n";

            var settings = TraySettings.Parse(text);
            Assert.AreEqual("C:\\Program Files\\nodejs\\node.exe", settings.NodePath);
            Assert.AreEqual("C:\\bridge\\dist\\index.js", settings.BridgeEntry);
            Assert.AreEqual("C:\\data=bridge", settings.DataHome);

            var parsedAgain = TraySettings.Parse(settings.ToIni());
            Assert.AreEqual(settings.NodePath, parsedAgain.NodePath);
            Assert.AreEqual(settings.BridgeEntry, parsedAgain.BridgeEntry);
            Assert.AreEqual(settings.DataHome, parsedAgain.DataHome);
        }

        [TestMethod]
        public void UnknownKeysAreIgnored()
        {
            var settings = TraySettings.Parse("unknown=value\nnode=C:\\node.exe\n");

            Assert.AreEqual("C:\\node.exe", settings.NodePath);
            Assert.AreEqual(string.Empty, settings.BridgeEntry);
        }

        [TestMethod]
        public void MissingExecutablesAreNotRunnable()
        {
            var settings = new TraySettings
            {
                NodePath = @"C:\does-not-exist\node.exe",
                BridgeEntry = @"C:\does-not-exist\index.js",
            };

            Assert.IsFalse(settings.IsRunnable);
        }

        [TestMethod]
        public void BuildsTheBundledNodePath()
        {
            Assert.AreEqual(
                Path.Combine("C:\\Agent Bridge", "bridge", "node.exe"),
                TraySettings.BundledNodePath("C:\\Agent Bridge"));
        }
    }
}

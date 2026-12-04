using System;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AgentBridgeTray.Tests
{
    [TestClass]
    public sealed class TrayCommandLineTests
    {
        [TestMethod]
        public void ParsesAutostartAndOpenUiSwitches()
        {
            var commandLine = TrayCommandLine.Parse(new[] { "--autostart", "--open-ui" });

            Assert.IsTrue(commandLine.Silent);
            Assert.IsTrue(commandLine.OpenUi);
        }

        [TestMethod]
        public void DefaultsToNeitherSwitch()
        {
            var commandLine = TrayCommandLine.Parse(null);

            Assert.IsFalse(commandLine.Silent);
            Assert.IsFalse(commandLine.OpenUi);
        }

        [TestMethod]
        public void IgnoresUnknownAndEmptyArguments()
        {
            var commandLine = TrayCommandLine.Parse(new[] { "", " ", "--unknown", null! });

            Assert.IsFalse(commandLine.Silent);
            Assert.IsFalse(commandLine.OpenUi);
        }

        [TestMethod]
        public void SwitchMatchingIsCaseInsensitive()
        {
            var commandLine = TrayCommandLine.Parse(new[] { "--AUTOSTART", "--Open-UI" });

            Assert.IsTrue(commandLine.Silent);
            Assert.IsTrue(commandLine.OpenUi);
        }

        [TestMethod]
        public void UsesTheDocumentedOpenUiEventName()
        {
            Assert.AreEqual(@"Local\AgentBridgeTray.OpenUi", TrayCommandLine.OpenUiEventName);
        }
    }
}

using System;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AgentBridgeTray.Tests
{
    [TestClass]
    public sealed class AutostartTests
    {
        [TestMethod]
        public void BuildsAQuotedRunCommand()
        {
            var command = Autostart.BuildCommand(@"C:\Program Files\AgentBridgeTray\AgentBridgeTray.exe");

            Assert.AreEqual(
                "\"C:\\Program Files\\AgentBridgeTray\\AgentBridgeTray.exe\" --autostart",
                command);
        }

        [TestMethod]
        public void RejectsAnEmptyExecutablePath()
        {
            Assert.ThrowsException<ArgumentException>(() => Autostart.BuildCommand(""));
        }
    }
}

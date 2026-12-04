using System;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AgentBridgeTray.Tests
{
    [TestClass]
    public sealed class ControlProtocolTests
    {
        private const string ValidLine =
            "AGENT_BRIDGE_READY\t1\t0.7.0\thttp://127.0.0.1:8765/mcp\thttp://127.0.0.1:8765/health\thttp://127.0.0.1:8765/ui/#token=abc123\trunning";

        [TestMethod]
        public void ParsesAValidReadyLine()
        {
            Assert.IsTrue(ControlProtocol.TryParseReadyLine(ValidLine, out var info, out var error), error);
            Assert.IsNotNull(info);
            Assert.AreEqual("0.7.0", info!.AppVersion);
            Assert.AreEqual("http://127.0.0.1:8765/mcp", info.McpUrl);
            Assert.AreEqual("http://127.0.0.1:8765/health", info.HealthUrl);
            Assert.AreEqual("http://127.0.0.1:8765/ui/#token=abc123", info.UiUrl);
            Assert.AreEqual("running", info.TunnelState);
        }

        [TestMethod]
        public void ParsesAnEmptyUiField()
        {
            const string line =
                "AGENT_BRIDGE_READY\t1\t0.7.0\thttp://127.0.0.1:8765/mcp\thttp://127.0.0.1:8765/health\t\tdisabled";

            Assert.IsTrue(ControlProtocol.TryParseReadyLine(line, out var info, out var error), error);
            Assert.IsNotNull(info);
            Assert.AreEqual(string.Empty, info!.UiUrl);
            Assert.AreEqual("disabled", info.TunnelState);
        }

        [TestMethod]
        public void RejectsUnsupportedProtocolVersions()
        {
            var line = ValidLine.Replace("READY\t1\t", "READY\t2\t");

            Assert.IsFalse(ControlProtocol.TryParseReadyLine(line, out var info, out var error));
            Assert.IsNull(info);
            StringAssert.Contains(error, "version");
        }

        [TestMethod]
        public void RejectsNonLoopbackEndpoints()
        {
            var line = ValidLine.Replace("http://127.0.0.1:8765/mcp", "http://example.com/mcp");

            Assert.IsFalse(ControlProtocol.TryParseReadyLine(line, out var info, out var error));
            Assert.IsNull(info);
            StringAssert.Contains(error, "MCP");
        }

        [TestMethod]
        public void RejectsUiUrlsWithoutAToken()
        {
            var line = ValidLine.Replace("/#token=abc123", "/");

            Assert.IsFalse(ControlProtocol.TryParseReadyLine(line, out var info, out var error));
            Assert.IsNull(info);
            StringAssert.Contains(error, "UI");
        }

        [TestMethod]
        public void DoesNotLeakTheTokenWhenTheLineIsInvalid()
        {
            const string line =
                "AGENT_BRIDGE_READY\t1\t0.7.0\thttp://example.com/mcp\thttp://127.0.0.1:1/health\thttp://127.0.0.1:1/ui/#token=super-secret\trunning";

            Assert.IsFalse(ControlProtocol.TryParseReadyLine(line, out _, out var error));
            Assert.IsFalse(error.IndexOf("super-secret", StringComparison.Ordinal) >= 0);
        }

        [TestMethod]
        public void ValidatesUiUrlsBeforeOpeningTheBrowser()
        {
            Assert.IsTrue(
                ControlProtocol.TryValidateUiUrl(
                    "http://127.0.0.1:8765/ui/#token=abc123",
                    out var valid));
            Assert.IsNotNull(valid);

            Assert.IsFalse(
                ControlProtocol.TryValidateUiUrl(
                    "http://example.com/ui/#token=abc123",
                    out _));
            Assert.IsFalse(
                ControlProtocol.TryValidateUiUrl(
                    "http://127.0.0.1:8765/ui/",
                    out _));
            Assert.IsFalse(
                ControlProtocol.TryValidateUiUrl(
                    "https://127.0.0.1:8765/ui/#token=abc123",
                    out _));
        }
    }
}

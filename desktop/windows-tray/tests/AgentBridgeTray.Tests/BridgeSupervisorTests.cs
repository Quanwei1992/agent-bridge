using System;
using System.IO;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AgentBridgeTray.Tests
{
    [TestClass]
    public sealed class BridgeSupervisorTests
    {
        [TestMethod]
        public async Task StartsReadsTheReadyLineAndStopsGracefully()
        {
            var supervisor = new BridgeSupervisor();
            try
            {
                await supervisor.StartAsync(CreateOptions("fake-bridge.mjs"));
                Assert.AreEqual(BridgeState.Running, supervisor.State);
                Assert.IsNotNull(supervisor.Current);
                Assert.AreEqual(
                    "http://127.0.0.1:1/ui/#token=test-token",
                    supervisor.Current!.UiUrl);

                await supervisor.StopAsync(3_000);
                Assert.AreEqual(BridgeState.Stopped, supervisor.State);
                Assert.IsNull(supervisor.Current);
            }
            finally
            {
                supervisor.Dispose();
            }
        }

        [TestMethod]
        public async Task RejectsAMalformedReadyLineWithoutLeakingTheToken()
        {
            var supervisor = new BridgeSupervisor();
            try
            {
                await supervisor.StartAsync(CreateOptions("fake-malformed.mjs"));
                Assert.AreEqual(BridgeState.Failed, supervisor.State);
                Assert.IsNotNull(supervisor.LastError);
                Assert.IsFalse(supervisor.LastError!.IndexOf("super-secret", StringComparison.Ordinal) >= 0);
            }
            finally
            {
                supervisor.Dispose();
            }
        }

        [TestMethod]
        public async Task FailsWhenTheProcessExitsBeforeReady()
        {
            var supervisor = new BridgeSupervisor();
            try
            {
                await supervisor.StartAsync(CreateOptions("fake-exit.mjs"));
                Assert.AreEqual(BridgeState.Failed, supervisor.State);
                Assert.IsNotNull(supervisor.LastError);
                StringAssert.Contains(supervisor.LastError!, "fake startup failure");
            }
            finally
            {
                supervisor.Dispose();
            }
        }

        [TestMethod]
        public async Task FailsWhenTheReadyLineNeverArrives()
        {
            var supervisor = new BridgeSupervisor();
            try
            {
                var options = CreateOptions("fake-hang.mjs");
                options.ReadyTimeoutMs = 400;

                await supervisor.StartAsync(options);

                Assert.AreEqual(BridgeState.Failed, supervisor.State);
                Assert.IsNotNull(supervisor.LastError);
                StringAssert.Contains(supervisor.LastError!, "ready");
            }
            finally
            {
                supervisor.Dispose();
            }
        }

        [TestMethod]
        public async Task FailsClearlyWhenNodeIsMissing()
        {
            var supervisor = new BridgeSupervisor();
            try
            {
                await supervisor.StartAsync(new BridgeLaunchOptions
                {
                    NodePath = Path.Combine(Path.GetTempPath(), "missing-node.exe"),
                    BridgeEntry = FakePath("fake-bridge.mjs"),
                    ReadyTimeoutMs = 1_000,
                });

                Assert.AreEqual(BridgeState.Failed, supervisor.State);
                Assert.IsNotNull(supervisor.LastError);
                StringAssert.Contains(supervisor.LastError!, "node.exe");
            }
            finally
            {
                supervisor.Dispose();
            }
        }

        [TestMethod]
        public async Task StopWithoutAProcessIsIdempotent()
        {
            var supervisor = new BridgeSupervisor();
            try
            {
                await supervisor.StopAsync(100);
                await supervisor.StopAsync(100);
                Assert.AreEqual(BridgeState.Stopped, supervisor.State);
            }
            finally
            {
                supervisor.Dispose();
            }
        }

        private static BridgeLaunchOptions CreateOptions(string script)
        {
            var nodePath = TraySettings.FindNodePath();
            Assert.IsNotNull(nodePath, "Node.js is required to run the bridge supervisor tests.");
            Assert.IsTrue(File.Exists(FakePath(script)), "Fake bridge script is missing: " + script);

            return new BridgeLaunchOptions
            {
                NodePath = nodePath!,
                BridgeEntry = FakePath(script),
                ReadyTimeoutMs = 5_000,
            };
        }

        private static string FakePath(string name)
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, name);
        }
    }
}

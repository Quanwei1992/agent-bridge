using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace AgentBridgeTray
{
    public enum BridgeState
    {
        Stopped,
        Starting,
        Running,
        Stopping,
        Failed,
    }

    public sealed class BridgeStateChangedEventArgs : EventArgs
    {
        public BridgeStateChangedEventArgs(BridgeState state, string? detail)
        {
            State = state;
            Detail = detail;
        }

        public BridgeState State { get; }

        public string? Detail { get; }
    }

    public sealed class BridgeReadyEventArgs : EventArgs
    {
        public BridgeReadyEventArgs(BridgeReadyInfo info)
        {
            Info = info;
        }

        public BridgeReadyInfo Info { get; }
    }

    public sealed class BridgeFailureEventArgs : EventArgs
    {
        public BridgeFailureEventArgs(string message)
        {
            Message = message;
        }

        public string Message { get; }
    }

    public sealed class BridgeLaunchOptions
    {
        public string NodePath { get; set; } = string.Empty;

        public string BridgeEntry { get; set; } = string.Empty;

        public string DataHome { get; set; } = string.Empty;

        public int ReadyTimeoutMs { get; set; } = 30_000;
    }

    public sealed class BridgeStartupException : Exception
    {
        public BridgeStartupException(string message)
            : base(message)
        {
        }
    }

    /// <summary>
    /// Owns the `agent-bridge start --ui --control-stdio
    /// --keep-running-on-tunnel-failure` child process.
    /// </summary>
    public sealed class BridgeSupervisor : IDisposable
    {
        private const int DefaultStopTimeoutMs = 10_000;
        private const int MaxStderrLines = 32;

        private readonly object _gate = new object();
        private readonly SemaphoreSlim _operationLock = new SemaphoreSlim(1, 1);
        private readonly Queue<string> _stderrLines = new Queue<string>();

        private Process? _process;
        private JobObject? _job;
        private TaskCompletionSource<BridgeReadyInfo>? _ready;
        private TaskCompletionSource<int>? _exited;
        private BridgeState _state = BridgeState.Stopped;
        private BridgeReadyInfo? _current;
        private string? _lastError;
        private bool _stopRequested;
        private bool _disposed;
        private int _generation;

        public event EventHandler<BridgeStateChangedEventArgs>? StateChanged;

        public event EventHandler<BridgeReadyEventArgs>? Ready;

        public event EventHandler<BridgeFailureEventArgs>? Failed;

        public BridgeState State
        {
            get
            {
                lock (_gate)
                {
                    return _state;
                }
            }
        }

        public BridgeReadyInfo? Current
        {
            get
            {
                lock (_gate)
                {
                    return _current;
                }
            }
        }

        public string? LastError
        {
            get
            {
                lock (_gate)
                {
                    return _lastError;
                }
            }
        }

        public int? ProcessId
        {
            get
            {
                lock (_gate)
                {
                    try
                    {
                        return _process == null ? (int?)null : _process.Id;
                    }
                    catch
                    {
                        return null;
                    }
                }
            }
        }

        public async Task StartAsync(BridgeLaunchOptions options)
        {
            if (options == null)
            {
                throw new ArgumentNullException(nameof(options));
            }

            await _operationLock.WaitAsync().ConfigureAwait(false);
            try
            {
                BridgeState state;
                lock (_gate)
                {
                    state = _state;
                }

                if (state == BridgeState.Starting || state == BridgeState.Running || state == BridgeState.Stopping)
                {
                    return;
                }

                ThrowIfDisposed();

                if (state == BridgeState.Failed)
                {
                    await ShutDownProcessAsync(force: true, timeoutMs: 500).ConfigureAwait(false);
                }

                var generation = ++_generation;
                var ready = new TaskCompletionSource<BridgeReadyInfo>(
                    TaskCreationOptions.RunContinuationsAsynchronously);
                var exited = new TaskCompletionSource<int>(
                    TaskCreationOptions.RunContinuationsAsynchronously);

                lock (_gate)
                {
                    _ready = ready;
                    _exited = exited;
                    _stopRequested = false;
                    _lastError = null;
                    _current = null;
                    _stderrLines.Clear();
                    _state = BridgeState.Starting;
                }

                RaiseState(BridgeState.Starting, null);

                Process? process = null;
                JobObject? job = null;
                try
                {
                    var startInfo = CreateStartInfo(options);
                    var startedProcess = new Process
                    {
                        StartInfo = startInfo,
                        EnableRaisingEvents = true,
                    };
                    process = startedProcess;
                    startedProcess.OutputDataReceived += (_, args) => OnOutput(generation, args.Data);
                    startedProcess.ErrorDataReceived += (_, args) => OnError(generation, args.Data);
                    startedProcess.Exited += (_, _) => OnExited(generation, startedProcess);

                    if (!startedProcess.Start())
                    {
                        throw new BridgeStartupException("The bridge process did not start.");
                    }

                    lock (_gate)
                    {
                        _process = startedProcess;
                        _exited = exited;
                    }

                    try
                    {
                        job = new JobObject();
                        job.Assign(startedProcess);
                        lock (_gate)
                        {
                            _job = job;
                        }
                    }
                    catch
                    {
                        job?.Dispose();
                        job = null;
                    }

                    startedProcess.BeginOutputReadLine();
                    startedProcess.BeginErrorReadLine();

                    var readyTask = ready.Task;
                    var exitTask = exited.Task;
                    var timeoutTask = Task.Delay(Math.Max(100, options.ReadyTimeoutMs));
                    var completed = await Task.WhenAny(readyTask, exitTask, timeoutTask).ConfigureAwait(false);

                    if (completed == readyTask)
                    {
                        var info = await readyTask.ConfigureAwait(false);
                        lock (_gate)
                        {
                            if (generation != _generation)
                            {
                                return;
                            }

                            _current = info;
                            _state = BridgeState.Running;
                            _lastError = null;
                        }

                        RaiseState(BridgeState.Running, null);
                        RaiseReady(info);
                        return;
                    }

                    if (completed == exitTask)
                    {
                        var exitCode = await exitTask.ConfigureAwait(false);
                        throw new BridgeStartupException(GetStartupFailure(exitCode));
                    }

                    throw new BridgeStartupException(
                        "Agent Bridge did not become ready within the startup timeout.");
                }
                catch (Exception error)
                {
                    var message = SafeFailureMessage(error);
                    await ShutDownProcessAsync(force: true, timeoutMs: 2_000).ConfigureAwait(false);
                    try
                    {
                        process?.Dispose();
                    }
                    catch
                    {
                        // Ignore cleanup failures on the startup path.
                    }

                    lock (_gate)
                    {
                        if (generation == _generation)
                        {
                            _state = BridgeState.Failed;
                            _lastError = message;
                            _current = null;
                        }
                    }

                    RaiseState(BridgeState.Failed, message);
                    RaiseFailed(message);
                }
            }
            finally
            {
                _operationLock.Release();
            }
        }

        public async Task StopAsync(int timeoutMs = DefaultStopTimeoutMs)
        {
            await _operationLock.WaitAsync().ConfigureAwait(false);
            try
            {
                Process? process;
                TaskCompletionSource<int>? exited;
                var stoppedWithoutProcess = false;
                lock (_gate)
                {
                    process = _process;
                    exited = _exited;
                    if (process == null || exited == null)
                    {
                        if (_state == BridgeState.Failed)
                        {
                            _state = BridgeState.Stopped;
                            _current = null;
                            stoppedWithoutProcess = true;
                        }
                    }
                    else
                    {
                        _stopRequested = true;
                        _state = BridgeState.Stopping;
                    }
                }

                if (process == null || exited == null)
                {
                    if (stoppedWithoutProcess)
                    {
                        RaiseState(BridgeState.Stopped, null);
                    }

                    return;
                }

                RaiseState(BridgeState.Stopping, null);

                try
                {
                    process.StandardInput.WriteLine("shutdown");
                    process.StandardInput.Flush();
                    process.StandardInput.Close();
                }
                catch
                {
                    // The process may already be gone; the wait/job fallback below handles it.
                }

                var exitTask = exited.Task;
                var timeoutTask = Task.Delay(Math.Max(100, timeoutMs));
                var completed = await Task.WhenAny(exitTask, timeoutTask).ConfigureAwait(false);
                if (completed != exitTask)
                {
                    lock (_gate)
                    {
                        if (_job != null)
                        {
                            _job.Terminate();
                        }
                    }

                    try
                    {
                        if (!process.HasExited)
                        {
                            process.Kill();
                        }
                    }
                    catch
                    {
                        // Best effort; closing the job object below is the fallback.
                    }

                    await Task.WhenAny(exitTask, Task.Delay(2_000)).ConfigureAwait(false);
                }

                JobObject? job;
                lock (_gate)
                {
                    job = _job;
                    _job = null;
                    _process = null;
                    _ready = null;
                    _exited = null;
                    _stopRequested = false;
                    _current = null;
                    _state = BridgeState.Stopped;
                }

                job?.Dispose();
                try
                {
                    process.Dispose();
                }
                catch
                {
                    // Process already disposed or exited; ignore.
                }

                RaiseState(BridgeState.Stopped, null);
            }
            finally
            {
                _operationLock.Release();
            }
        }

        public async Task RestartAsync(BridgeLaunchOptions options, int stopTimeoutMs = DefaultStopTimeoutMs)
        {
            await StopAsync(stopTimeoutMs).ConfigureAwait(false);
            await StartAsync(options).ConfigureAwait(false);
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            try
            {
                StopAsync(3_000).GetAwaiter().GetResult();
            }
            catch
            {
                // Best effort on exit.
            }

            JobObject? job;
            Process? process;
            lock (_gate)
            {
                job = _job;
                process = _process;
                _job = null;
                _process = null;
            }

            job?.Dispose();
            process?.Dispose();
            _operationLock.Dispose();
        }

        private void OnOutput(int generation, string? line)
        {
            if (line == null || line.Length == 0)
            {
                return;
            }

            lock (_gate)
            {
                if (generation != _generation)
                {
                    return;
                }
            }

            if (!line.StartsWith(ControlProtocol.ReadyPrefix, StringComparison.Ordinal))
            {
                return;
            }

            TaskCompletionSource<BridgeReadyInfo>? ready;
            lock (_gate)
            {
                ready = _ready;
            }

            if (ready == null)
            {
                return;
            }

            if (ControlProtocol.TryParseReadyLine(line, out var info, out var error) && info != null)
            {
                ready.TrySetResult(info);
            }
            else
            {
                ready.TrySetException(new BridgeStartupException(error));
            }
        }

        private void OnError(int generation, string? line)
        {
            if (line == null || line.Length == 0)
            {
                return;
            }

            lock (_gate)
            {
                if (generation != _generation)
                {
                    return;
                }

                if (_stderrLines.Count >= MaxStderrLines)
                {
                    _stderrLines.Dequeue();
                }

                _stderrLines.Enqueue(TrimForDisplay(line));
            }
        }

        private void OnExited(int generation, Process process)
        {
            var exitCode = -1;
            try
            {
                exitCode = process.ExitCode;
            }
            catch
            {
                // The process object may already be disposed.
            }

            TaskCompletionSource<int>? exited;
            var unexpected = false;
            string? message = null;
            lock (_gate)
            {
                if (generation != _generation)
                {
                    return;
                }

                exited = _exited;
                if (!_stopRequested && _state == BridgeState.Running)
                {
                    unexpected = true;
                    _state = BridgeState.Failed;
                    message = GetStartupFailure(exitCode);
                    _lastError = message;
                    _current = null;
                }
            }

            exited?.TrySetResult(exitCode);

            if (unexpected)
            {
                JobObject? job;
                lock (_gate)
                {
                    job = _job;
                    _job = null;
                }

                job?.Dispose();
                RaiseState(BridgeState.Failed, message);
                RaiseFailed(message ?? "The bridge process exited unexpectedly.");
            }
        }

        private async Task ShutDownProcessAsync(bool force, int timeoutMs)
        {
            Process? process;
            TaskCompletionSource<int>? exited;
            JobObject? job;
            lock (_gate)
            {
                process = _process;
                exited = _exited;
                job = _job;
            }

            if (process != null && exited != null)
            {
                try
                {
                    if (!force)
                    {
                        process.StandardInput.WriteLine("shutdown");
                        process.StandardInput.Flush();
                        process.StandardInput.Close();
                    }
                }
                catch
                {
                    // Ignore; the fallback below handles a dead process.
                }

                var completed = await Task.WhenAny(exited.Task, Task.Delay(Math.Max(100, timeoutMs))).ConfigureAwait(false);
                if (completed != exited.Task)
                {
                    try
                    {
                        if (!process.HasExited)
                        {
                            process.Kill();
                        }
                    }
                    catch
                    {
                        // Best effort.
                    }
                }
            }

            lock (_gate)
            {
                _process = null;
                _ready = null;
                _exited = null;
                _job = null;
            }

            job?.Dispose();
            try
            {
                process?.Dispose();
            }
            catch
            {
                // Ignore.
            }
        }

        private ProcessStartInfo CreateStartInfo(BridgeLaunchOptions options)
        {
            if (string.IsNullOrWhiteSpace(options.NodePath)
                || !string.Equals(Path.GetExtension(options.NodePath), ".exe", StringComparison.OrdinalIgnoreCase)
                || !File.Exists(options.NodePath))
            {
                throw new BridgeStartupException(
                    "node.exe was not found. Choose the Node.js executable in Settings.");
            }

            if (string.IsNullOrWhiteSpace(options.BridgeEntry) || !File.Exists(options.BridgeEntry))
            {
                throw new BridgeStartupException(
                    "dist/index.js was not found. Build Agent Bridge or choose the entry file in Settings.");
            }

            if (!string.IsNullOrWhiteSpace(options.DataHome) && !Path.IsPathRooted(options.DataHome))
            {
                throw new BridgeStartupException("The data home setting must be an absolute path.");
            }

            var entryDirectory = Path.GetDirectoryName(options.BridgeEntry);
            var packageRoot = entryDirectory == null ? null : Directory.GetParent(entryDirectory)?.FullName;

            var startInfo = new ProcessStartInfo
            {
                FileName = options.NodePath,
                Arguments = QuoteArgument(options.BridgeEntry)
                    + " start --ui --control-stdio --keep-running-on-tunnel-failure",
                WorkingDirectory = packageRoot ?? entryDirectory ?? Environment.CurrentDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
            };

            if (!string.IsNullOrWhiteSpace(options.DataHome))
            {
                startInfo.EnvironmentVariables["AGENT_BRIDGE_HOME"] = options.DataHome;
            }

            return startInfo;
        }

        private string GetStartupFailure(int exitCode)
        {
            string? cliError = null;
            lock (_gate)
            {
                foreach (var line in _stderrLines.ToArray())
                {
                    if (line.StartsWith("agent-bridge: ", StringComparison.Ordinal))
                    {
                        cliError = line;
                    }
                }
            }

            if (cliError != null && cliError.Trim().Length > 0)
            {
                return TrimForDisplay(cliError);
            }

            return "Agent Bridge exited before it was ready (code " + exitCode + ").";
        }

        private static string SafeFailureMessage(Exception error)
        {
            if (error is BridgeStartupException || error is TimeoutException)
            {
                return TrimForDisplay(error.Message);
            }

            return "Agent Bridge could not be started. Check the Settings paths and try again.";
        }

        private static string TrimForDisplay(string value)
        {
            var normalized = (value ?? string.Empty).Replace("\r", " ").Replace("\n", " ").Trim();
            return normalized.Length <= 500 ? normalized : normalized.Substring(0, 500);
        }

        private static string QuoteArgument(string value)
        {
            return "\"" + value + "\"";
        }

        private void RaiseState(BridgeState state, string? detail)
        {
            var handler = StateChanged;
            if (handler == null)
            {
                return;
            }

            try
            {
                handler(this, new BridgeStateChangedEventArgs(state, detail));
            }
            catch
            {
                // UI subscribers must not break the supervisor.
            }
        }

        private void RaiseReady(BridgeReadyInfo info)
        {
            var handler = Ready;
            if (handler == null)
            {
                return;
            }

            try
            {
                handler(this, new BridgeReadyEventArgs(info));
            }
            catch
            {
                // Ignore subscriber failures.
            }
        }

        private void RaiseFailed(string message)
        {
            var handler = Failed;
            if (handler == null)
            {
                return;
            }

            try
            {
                handler(this, new BridgeFailureEventArgs(message));
            }
            catch
            {
                // Ignore subscriber failures.
            }
        }

        private void ThrowIfDisposed()
        {
            if (_disposed)
            {
                throw new ObjectDisposedException(nameof(BridgeSupervisor));
            }
        }
    }
}

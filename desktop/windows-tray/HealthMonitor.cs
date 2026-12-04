using System;
using System.IO;
using System.Net.Http;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace AgentBridgeTray
{
    public sealed class HealthSnapshot
    {
        public bool Reachable { get; set; }

        public string Status { get; set; } = string.Empty;

        public string Version { get; set; } = string.Empty;

        public string TunnelState { get; set; } = string.Empty;

        public double UptimeSeconds { get; set; }

        public string? Error { get; set; }
    }

    /// <summary>
    /// Polls the unauthenticated loopback /health endpoint. It never receives
    /// the UI token and never logs response bodies.
    /// </summary>
    public sealed class HealthMonitor : IDisposable
    {
        private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(5);
        private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(3);

        private readonly HttpClient _http;
        private readonly Timer _timer;
        private readonly string _healthUrl;
        private readonly Action<HealthSnapshot> _onUpdate;
        private int _checking;
        private bool _disposed;

        public HealthMonitor(string healthUrl, Action<HealthSnapshot> onUpdate)
        {
            _healthUrl = healthUrl;
            _onUpdate = onUpdate;
            _http = new HttpClient(new HttpClientHandler { UseProxy = false })
            {
                Timeout = RequestTimeout,
            };
            _timer = new Timer(Check, null, TimeSpan.Zero, PollInterval);
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            _timer.Dispose();
            _http.Dispose();
        }

        private async void Check(object? state)
        {
            if (_disposed || Interlocked.Exchange(ref _checking, 1) == 1)
            {
                return;
            }

            try
            {
                using (var response = await _http.GetAsync(_healthUrl).ConfigureAwait(false))
                {
                    if (!response.IsSuccessStatusCode)
                    {
                        Report(new HealthSnapshot
                        {
                            Error = "Health check returned HTTP " + (int)response.StatusCode + ".",
                        });
                        return;
                    }

                    var text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var dto = Parse(text);
                    if (dto == null)
                    {
                        Report(new HealthSnapshot { Error = "Health check returned an invalid response." });
                        return;
                    }

                    Report(new HealthSnapshot
                    {
                        Reachable = true,
                        Status = dto.Status ?? string.Empty,
                        Version = dto.Version ?? string.Empty,
                        TunnelState = dto.Tunnel == null ? string.Empty : dto.Tunnel.State ?? string.Empty,
                        UptimeSeconds = dto.UptimeSeconds,
                    });
                }
            }
            catch
            {
                Report(new HealthSnapshot { Error = "Health endpoint is unreachable." });
            }
            finally
            {
                Interlocked.Exchange(ref _checking, 0);
            }
        }

        private void Report(HealthSnapshot snapshot)
        {
            if (_disposed)
            {
                return;
            }

            try
            {
                _onUpdate(snapshot);
            }
            catch
            {
                // A UI callback failure must not terminate the polling timer.
            }
        }

        private static HealthDto? Parse(string text)
        {
            if (string.IsNullOrWhiteSpace(text))
            {
                return null;
            }

            try
            {
                var serializer = new DataContractJsonSerializer(typeof(HealthDto));
                using (var stream = new MemoryStream(Encoding.UTF8.GetBytes(text)))
                {
                    return serializer.ReadObject(stream) as HealthDto;
                }
            }
            catch
            {
                return null;
            }
        }

        [DataContract]
        private sealed class HealthDto
        {
            [DataMember(Name = "status")]
            public string? Status { get; set; }

            [DataMember(Name = "version")]
            public string? Version { get; set; }

            [DataMember(Name = "uptimeSeconds")]
            public double UptimeSeconds { get; set; }

            [DataMember(Name = "tunnel")]
            public TunnelDto? Tunnel { get; set; }
        }

        [DataContract]
        private sealed class TunnelDto
        {
            [DataMember(Name = "state")]
            public string? State { get; set; }
        }
    }
}

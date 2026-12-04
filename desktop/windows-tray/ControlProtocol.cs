using System;
using System.Globalization;

namespace AgentBridgeTray
{
    /// <summary>
    /// Parsed startup handshake from `agent-bridge start --control-stdio`.
    /// The UI URL carries the per-start bearer token; never log this object.
    /// </summary>
    public sealed class BridgeReadyInfo
    {
        public BridgeReadyInfo(
            string appVersion,
            string mcpUrl,
            string healthUrl,
            string uiUrl,
            string tunnelState)
        {
            AppVersion = appVersion;
            McpUrl = mcpUrl;
            HealthUrl = healthUrl;
            UiUrl = uiUrl;
            TunnelState = tunnelState;
        }

        public string AppVersion { get; }

        public string McpUrl { get; }

        public string HealthUrl { get; }

        /// <summary>Empty when the local UI was disabled.</summary>
        public string UiUrl { get; }

        public string TunnelState { get; }
    }

    public static class ControlProtocol
    {
        public const string ReadyPrefix = "AGENT_BRIDGE_READY";
        public const int ProtocolVersion = 1;

        private const int FieldCount = 7;
        private const int MaxFieldLength = 8_192;
        private const string UiTokenFragmentPrefix = "#token=";

        /// <summary>
        /// Parses the ready line without ever including the raw line (which may
        /// contain the UI token) in the returned error.
        /// </summary>
        public static bool TryParseReadyLine(
            string? line,
            out BridgeReadyInfo? info,
            out string error)
        {
            info = null;
            error = string.Empty;

            if (line == null || line.Length == 0)
            {
                error = "The bridge did not send a startup message.";
                return false;
            }

            var normalized = line.TrimEnd('\r');
            var parts = normalized.Split('\t');
            if (parts.Length != FieldCount || !string.Equals(parts[0], ReadyPrefix, StringComparison.Ordinal))
            {
                error = "The bridge startup message was not recognized.";
                return false;
            }

            for (var index = 1; index < parts.Length; index++)
            {
                if (parts[index].Length > MaxFieldLength || parts[index].IndexOf('\n') >= 0 || parts[index].IndexOf('\r') >= 0)
                {
                    error = "The bridge startup message is malformed.";
                    return false;
                }
            }

            if (!int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out var protocolVersion)
                || protocolVersion != ProtocolVersion)
            {
                error = "The bridge control protocol version is not supported.";
                return false;
            }

            var appVersion = parts[2];
            var mcpUrl = parts[3];
            var healthUrl = parts[4];
            var uiUrl = parts[5];
            var tunnelState = parts[6];

            if (appVersion.Length == 0 || tunnelState.Length == 0)
            {
                error = "The bridge startup message is missing required fields.";
                return false;
            }

            if (!IsLoopbackEndpoint(mcpUrl, "/mcp", requireToken: false))
            {
                error = "The bridge reported an invalid MCP endpoint.";
                return false;
            }

            if (!IsLoopbackEndpoint(healthUrl, "/health", requireToken: false))
            {
                error = "The bridge reported an invalid health endpoint.";
                return false;
            }

            if (uiUrl.Length > 0 && !IsLoopbackEndpoint(uiUrl, "/ui", requireToken: true))
            {
                error = "The bridge reported an invalid UI endpoint.";
                return false;
            }

            info = new BridgeReadyInfo(appVersion, mcpUrl, healthUrl, uiUrl, tunnelState);
            return true;
        }

        /// <summary>Defense-in-depth before opening the UI in the default browser.</summary>
        public static bool TryValidateUiUrl(string? value, out Uri? uri)
        {
            return TryParseLoopbackEndpoint(value, "/ui", requireToken: true, out uri);
        }

        private static bool IsLoopbackEndpoint(string value, string expectedPath, bool requireToken)
        {
            return TryParseLoopbackEndpoint(value, expectedPath, requireToken, out _);
        }

        private static bool TryParseLoopbackEndpoint(
            string? value,
            string expectedPath,
            bool requireToken,
            out Uri? uri)
        {
            uri = null;
            if (value == null || value.Trim().Length == 0 || value.Length > MaxFieldLength)
            {
                return false;
            }

            if (!Uri.TryCreate(value, UriKind.Absolute, out var parsed))
            {
                return false;
            }

            if (!string.Equals(parsed.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (!IsLoopbackHost(parsed) || parsed.Port <= 0)
            {
                return false;
            }

            var path = parsed.AbsolutePath;
            var pathMatches = string.Equals(path, expectedPath, StringComparison.Ordinal)
                || (string.Equals(expectedPath, "/ui", StringComparison.Ordinal)
                    && string.Equals(path, "/ui/", StringComparison.Ordinal));
            if (!pathMatches)
            {
                return false;
            }

            if (requireToken)
            {
                var fragment = parsed.Fragment;
                if (fragment.Length <= UiTokenFragmentPrefix.Length
                    || !fragment.StartsWith(UiTokenFragmentPrefix, StringComparison.Ordinal))
                {
                    return false;
                }
            }

            uri = parsed;
            return true;
        }

        private static bool IsLoopbackHost(Uri uri)
        {
            if (uri.IsLoopback)
            {
                return true;
            }

            var host = uri.DnsSafeHost;
            return string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
                || string.Equals(host, "127.0.0.1", StringComparison.Ordinal)
                || string.Equals(host, "::1", StringComparison.Ordinal)
                || string.Equals(host, "[::1]", StringComparison.Ordinal);
        }
    }
}

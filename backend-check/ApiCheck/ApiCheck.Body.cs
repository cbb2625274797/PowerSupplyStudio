using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    // A binder default must never turn an omitted property into a real 0 V / 0 A device write.
    private static async Task BodyValidationChecks(MainViewModel vm, HttpClient http)
    {
        var state = await Send(http, "GET", "/api/v1/state");
        var id = state.GetProperty("sessionId").GetString()!;
        var session = (SimulatedSession)vm.ApiSession!;
        var volts = session.VoltageSetpoint;
        var amps = session.CurrentSetpoint;
        var enabled = session.OutputEnabled;

        async Task Rejected(string method, string path, string rawBody, int status, string code)
        {
            using var request = new HttpRequestMessage(new HttpMethod(method), path)
            {
                Content = new StringContent(rawBody, Encoding.UTF8, "application/json")
            };
            request.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString("N"));
            using var response = await http.SendAsync(request);
            var text = await response.Content.ReadAsStringAsync();
            Check((int)response.StatusCode == status, $"{method} {path}: expected {status}, got {(int)response.StatusCode}: {text}");
            Check(JsonDocument.Parse(text).RootElement.GetProperty("code").GetString() == code, $"{path}: expected code {code}, got {text}");
        }

        // The reported hazard: setpoints body without voltage/current used to bind 0 / 0 and pass validation.
        await Rejected("PUT", "/api/v1/control/setpoints", $"{{\"expectedSessionId\":\"{id}\"}}", 422, "invalid_request");
        await Rejected("PUT", "/api/v1/control/setpoints", $"{{\"expectedSessionId\":\"{id}\",\"voltage\":12}}", 422, "invalid_request");
        await Rejected("PUT", "/api/v1/control/setpoints", $"{{\"expectedSessionId\":\"{id}\",\"current\":0.5}}", 422, "invalid_request");
        await Rejected("PUT", "/api/v1/control/setpoints", $"{{\"expectedSessionId\":\"{id}\",\"voltage\":null,\"current\":0.5}}", 422, "invalid_request");
        Check(session.VoltageSetpoint == volts && session.CurrentSetpoint == amps, "an omitted setpoint field must not write the device");
        await Rejected("PUT", "/api/v1/control/output", $"{{\"enabled\":true}}", 422, "invalid_request");
        Check(session.OutputEnabled == enabled, "an omitted session field must not switch output");
        await Rejected("PUT", "/api/v1/control/limits", $"{{\"expectedSessionId\":\"{id}\",\"ovp\":20,\"ocp\":2}}", 422, "invalid_request");
        await Rejected("PUT", "/api/v1/settings/refresh", "{\"meterIndex\":1}", 422, "invalid_request");
        await Rejected("PUT", "/api/v1/settings/presets/1", "{\"name\":\"x\",\"voltage\":1,\"current\":1}", 422, "invalid_request");
        await Rejected("POST", "/api/v1/recording/start", "{}", 422, "invalid_request");
        Check(!vm.IsRecording, "an omitted session field must not start a recording");

        // No-argument routes declare an empty object; an empty or malformed body must not change state.
        var scanning = vm.IsScanning;
        var simulations = vm.IsSimulated;
        await Rejected("POST", "/api/v1/ble/scan/start", "", 400, "invalid_json");
        await Rejected("POST", "/api/v1/ble/scan/start", "[]", 422, "invalid_request");
        await Rejected("POST", "/api/v1/ble/scan/start", "{\"unexpected\":1}", 422, "invalid_request");
        await Rejected("POST", "/api/v1/simulation/start", "{\"unexpected\":1}", 422, "invalid_request");
        await Rejected("POST", "/api/v1/settings/save", "null", 422, "invalid_request");
        await Rejected("POST", "/api/v1/ble/connect", "{}", 422, "invalid_request");
        await Rejected("POST", "/api/v1/ble/connect", "{\"address\":\"00000000000a\"}", 422, "invalid_request");
        await Rejected("POST", "/api/v1/ble/connect", "{\"address\":\"000000000001\",\"extra\":true}", 422, "invalid_request");
        await Rejected("POST", "/api/v1/ble/disconnect", "{\"expectedSessionId\":\"none\"}", 422, "invalid_request");
        Check(vm.IsScanning == scanning && vm.IsSimulated == simulations, "a refused body must not start scanning or simulation");

        // Contract-valid precision is rejected at runtime; the contract must say so.
        await Error(http, "PUT", "/api/v1/control/setpoints", new { expectedSessionId = id, voltage = 1.2345, current = 0.5 }, 422, "invalid_request");
        var contract = await Send(http, "GET", "/openapi.json");
        var properties = contract.GetProperty("components").GetProperty("schemas").GetProperty("SetpointsRequest")
            .GetProperty("allOf")[1].GetProperty("properties");
        Check(properties.GetProperty("voltage").GetProperty("multipleOf").GetDouble() == 0.001
            && properties.GetProperty("current").GetProperty("multipleOf").GetDouble() == 0.001,
            "setpoint contract declares the three-decimal precision the server enforces");
        Pass("omitted/malformed mutating bodies are refused before binding; no default-valued device write");
    }

    // A body of unknown length must not fall through to 500 when it exceeds the limit.
    private static async Task ChunkedBodyChecks(MainViewModelApiBackend backend)
    {
        // Drive the real host through a raw socket so no Content-Length is ever sent.
        var host = new PowerSupplyStudio.Api.ApiHost(backend);
        await host.StartAsync();
        try
        {
            var port = new Uri(host.Endpoint!).Port;
            using var client = new TcpClient();
            await client.ConnectAsync(IPAddress.Loopback, port);
            await using var stream = client.GetStream();
            var head = $"POST /api/v1/settings/save HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                + $"Authorization: Bearer {host.Token}\r\nContent-Type: application/json\r\n"
                + $"Idempotency-Key: {Guid.NewGuid():N}\r\n"
                + "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            await stream.WriteAsync(Encoding.ASCII.GetBytes(head));
            var chunk = new string('x', 16 * 1024);
            for (int index = 0; index < 6; index++)
                await stream.WriteAsync(Encoding.ASCII.GetBytes($"{chunk.Length:X}\r\n{chunk}\r\n"));
            await stream.WriteAsync(Encoding.ASCII.GetBytes("0\r\n\r\n"));
            await stream.FlushAsync();
            using var reader = new StreamReader(stream, Encoding.UTF8);
            var statusLine = await reader.ReadLineAsync();
            Check(statusLine is not null && statusLine.Contains("413", StringComparison.Ordinal),
                $"chunked over-limit body must answer 413, got: {statusLine}");
            var body = await reader.ReadToEndAsync();
            Check(body.Contains("body_too_large", StringComparison.Ordinal), $"chunked over-limit body code, got: {body}");
            Pass("unknown-length over-limit body is refused with 413 body_too_large");
        }
        finally { await host.StopAsync(); }
    }
}

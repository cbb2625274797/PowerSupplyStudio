using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Windows;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    private static async Task HostCapacityChecks(MainViewModelApiBackend backend)
    {
        var proxy = new DelayedBackend(backend);
        await using (var host = new ApiHost(proxy))
        {
            await host.StartAsync();
            using var http = Client(host);
            var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var reached = 0;
            var allEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            proxy.State = async token =>
            {
                if (Interlocked.Increment(ref reached) == 16) allEntered.TrySetResult();
                await gate.Task.WaitAsync(token);
                return await backend.GetStateAsync(token);
            };
            var active = Enumerable.Range(0, 16).Select(_ => http.GetAsync("/api/v1/state")).ToArray();
            await allEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Error(http, "GET", "/api/v1/state", null, 429, "too_many_requests");
            gate.TrySetResult();
            var responses = await Task.WhenAll(active);
            foreach (var response in responses) { Check(response.StatusCode == HttpStatusCode.OK, "accepted concurrent read response"); response.Dispose(); }
            await host.StopAsync();
        }

        using var occupied = new TcpListener(System.Net.IPAddress.Loopback, 0);
        occupied.Start();
        var occupiedPort = ((IPEndPoint)occupied.LocalEndpoint).Port;
        await using var conflicting = new ApiHost(backend, occupiedPort);
        try
        {
            await conflicting.StartAsync();
            throw new InvalidDataException("expected a deterministic isolated loopback bind conflict");
        }
        catch (InvalidOperationException)
        {
            Check(conflicting.StartupError is not null && conflicting.StartupError.Contains("Loopback listener port", StringComparison.Ordinal),
                "port conflict has a diagnostic startup status");
        }
        finally { occupied.Stop(); }
        Pass("16-request limit returns 429 and an isolated loopback port conflict is diagnosable");
    }

    private static async Task TimeoutChecks(MainViewModelApiBackend backend)
    {
        var proxy = new DelayedBackend(backend);
        await using var host = new ApiHost(proxy); // Exercise the production 15-second deadline.
        await host.StartAsync();
        using var http = Client(host);
        var completion = new TaskCompletionSource<ApiOperationResponse>(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        proxy.Output = (_, _, _, _) =>
        {
            Interlocked.Increment(ref calls); entered.TrySetResult();
            return completion.Task; // Deliberately ignore cancellation: simulate a late backend write.
        };
        var key = Guid.NewGuid().ToString("N");
        var request = Error(http, "PUT", "/api/v1/control/output", new { expectedSessionId = "synthetic-late", enabled = false },
            504, "operation_unknown", key: key);
        await entered.Task;
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        await request;
        Check(elapsed.Elapsed >= TimeSpan.FromSeconds(13) && elapsed.Elapsed < TimeSpan.FromSeconds(24), "production deadline emitted 504 on time");
        await Error(http, "PUT", "/api/v1/control/output", new { expectedSessionId = "synthetic-late", enabled = false },
            409, "duplicate_operation", key: key);
        Check(calls == 1, "timed out write was not retried");
        var stop = host.StopAsync();
        await Task.Delay(80);
        Check(!stop.IsCompleted, "shutdown drains the cancellation-ignoring backend before releasing it");
        completion.TrySetResult(new ApiOperationResponse(Guid.NewGuid(), "synthetic-late", "confirmed", await backend.GetStateAsync(default)));
        await stop;
        // Rebinding proves that no production listener was used or left running.
        using var listener = new TcpListener(System.Net.IPAddress.Loopback, http.BaseAddress!.Port);
        listener.Start(); listener.Stop();
        Pass("production 15-second 504 operation_unknown, no late confirmed response, duplicate-key no retry and shutdown drain");

        await using var shutdownHost = new ApiHost(proxy);
        await shutdownHost.StartAsync();
        using var shutdownHttp = Client(shutdownHost);
        var shutdownEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        proxy.State = async token =>
        {
            shutdownEntered.TrySetResult();
            await Task.Delay(Timeout.Infinite, token);
            return await backend.GetStateAsync(token);
        };
        var reading = Error(shutdownHttp, "GET", "/api/v1/state", null, 503, "stopping");
        await shutdownEntered.Task;
        await shutdownHost.StopAsync();
        await reading;
        Pass("stopping cancels an in-flight HTTP read with 503 and releases its listener");
    }

    private static HttpClient Client(ApiHost host)
    {
        var client = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        { BaseAddress = new Uri(host.Endpoint!), Timeout = TimeSpan.FromSeconds(25) };
        client.DefaultRequestHeaders.Authorization = new("Bearer", host.Token);
        return client;
    }

    private sealed class DelayedBackend(MainViewModelApiBackend backend) : ApiBackendBase
    {
        public Func<CancellationToken, Task<ApiStateResponse>>? State { get; set; }
        public Func<Guid, string, bool, CancellationToken, Task<ApiOperationResponse>>? Output { get; set; }
        public override Task<ApiStateResponse> GetStateAsync(CancellationToken token) => State?.Invoke(token) ?? backend.GetStateAsync(token);
        public override Task<ApiOperationResponse> SetOutputAsync(Guid id, string session, bool enabled, CancellationToken token) =>
            Output?.Invoke(id, session, enabled, token) ?? backend.SetOutputAsync(id, session, enabled, token);
    }
}

using System.Collections.Concurrent;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Json;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

namespace PowerSupplyStudio.Api;

public sealed class ApiHost : IAsyncDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    // The already-parsed mutating body, so a route can require the properties its contract declares
    // instead of accepting the binder's silent 0 / false defaults for omitted fields.
    private const string BodyKey = "PowerSupplyStudio.Api.Body";
    private readonly IApiBackend _backend;
    private readonly int _port;
    private readonly TimeSpan _requestTimeout;
    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly SemaphoreSlim _requestGate = new(16, 16);
    private readonly ConcurrentDictionary<string, byte[]> _usedIdempotencyKeys = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<long, Task> _backendOperations = new();
    private long _operationSequence;
    private readonly string _token;
    private readonly byte[] _tokenHash;
    private CancellationTokenSource _shutdown = new();
    private WebApplication? _app;
    private volatile bool _stopping;
    private string? _endpoint;

    public string Token => _token;
    public string? Endpoint => _endpoint;
    public string? StartupError { get; private set; }
    public bool IsRunning => _app is not null && !_stopping;
    public IReadOnlyDictionary<string, IReadOnlySet<string>> RegisteredRoutes { get; private set; }
        = new Dictionary<string, IReadOnlySet<string>>();

    public ApiHost(IApiBackend backend, int port = 0, TimeSpan? requestTimeout = null)
    {
        _backend = backend ?? throw new ArgumentNullException(nameof(backend));
        if (port is < 0 or > 65535) throw new ArgumentOutOfRangeException(nameof(port));
        _port = port;
        _requestTimeout = requestTimeout ?? TimeSpan.FromSeconds(15);
        if (_requestTimeout <= TimeSpan.Zero || _requestTimeout > TimeSpan.FromMinutes(1))
            throw new ArgumentOutOfRangeException(nameof(requestTimeout));
        _token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        _tokenHash = SHA256.HashData(Encoding.ASCII.GetBytes(_token));
    }

    public async Task StartAsync(CancellationToken cancellationToken = default)
    {
        await _lifecycleGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_app is not null) return;
            if (!_backendOperations.IsEmpty)
                throw new InvalidOperationException("Previous API operations have not finished; restart is unsafe.");
            if (_shutdown.IsCancellationRequested)
            {
                _shutdown.Dispose();
                _shutdown = new CancellationTokenSource();
            }
            _stopping = false;
            StartupError = null;
            var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions
            {
                Args = [], ApplicationName = typeof(ApiHost).Assembly.GetName().Name,
                ContentRootPath = AppContext.BaseDirectory
            });
            // This embedded listener does not accept external host/endpoint settings.
            builder.Configuration.Sources.Clear();
            builder.Logging.ClearProviders();
            builder.WebHost.ConfigureKestrel(options =>
            {
                options.Listen(IPAddress.Loopback, _port);
                options.Limits.MaxRequestBodySize = 64 * 1024;
                options.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(5);
                options.Limits.KeepAliveTimeout = TimeSpan.FromSeconds(15);
                options.Limits.MaxConcurrentConnections = 32;
            });
            builder.Services.Configure<JsonOptions>(options =>
            {
                options.SerializerOptions.MaxDepth = 16;
                options.SerializerOptions.PropertyNameCaseInsensitive = false;
            });
            var app = builder.Build();
            ConfigureMiddleware(app);
            MapRoutes(app);
            try
            {
                await app.StartAsync(cancellationToken).ConfigureAwait(false);
                RegisteredRoutes = ((IEndpointRouteBuilder)app).DataSources.SelectMany(source => source.Endpoints)
                    .OfType<Microsoft.AspNetCore.Routing.RouteEndpoint>()
                    .Where(endpoint => endpoint.RoutePattern.RawText is not null)
                    .GroupBy(endpoint => endpoint.RoutePattern.RawText!, StringComparer.OrdinalIgnoreCase)
                    .ToDictionary(group => group.Key, group =>
                        (IReadOnlySet<string>)new HashSet<string>(group.SelectMany(endpoint =>
                            endpoint.Metadata.GetMetadata<IHttpMethodMetadata>()?.HttpMethods ?? new[] { "GET" }),
                            StringComparer.OrdinalIgnoreCase), StringComparer.OrdinalIgnoreCase);
                var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()
                    ?.Addresses.SingleOrDefault();
                if (address is null || !Uri.TryCreate(address, UriKind.Absolute, out var uri)
                    || !IPAddress.TryParse(uri.Host, out var ip) || !IPAddress.IsLoopback(ip))
                    throw new InvalidOperationException("Kestrel did not provide a loopback-only address.");
                _endpoint = $"http://127.0.0.1:{uri.Port}";
                _app = app;
            }
            catch (Exception exception)
            {
                StartupError = FormatStartupFailure(exception, _port);
                await app.DisposeAsync().ConfigureAwait(false);
                throw new InvalidOperationException(StartupError, exception);
            }
        }
        finally { _lifecycleGate.Release(); }
    }

    public async Task StopAsync(CancellationToken cancellationToken = default)
    {
        await _lifecycleGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            _stopping = true;
            _shutdown.Cancel();
            var app = _app;
            _app = null;
            _endpoint = null;
            if (app is not null)
            {
                using var stopTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                stopTimeout.CancelAfter(TimeSpan.FromSeconds(8));
                try
                {
                    await app.StopAsync(stopTimeout.Token).ConfigureAwait(false);
                    var pending = _backendOperations.Values.ToArray();
                    if (pending.Length > 0)
                    {
                        // Observe failures without changing the already-returned HTTP outcome.
                        var drain = Task.WhenAll(pending.Select(async operation =>
                        {
                            try { await operation.ConfigureAwait(false); } catch { }
                        }));
                        await drain.WaitAsync(stopTimeout.Token).ConfigureAwait(false);
                    }
                }
                finally { await app.DisposeAsync().ConfigureAwait(false); }
            }
        }
        finally { _lifecycleGate.Release(); }
    }

    private void ConfigureMiddleware(WebApplication app)
    {
        app.Use(async (context, next) =>
        {
            var requestId = Guid.NewGuid().ToString("N");
            context.Response.Headers["X-Request-Id"] = requestId;
            context.Response.Headers["Cache-Control"] = "no-store";
            context.Response.Headers["X-Content-Type-Options"] = "nosniff";

            try
            {
                if (_stopping) { await WriteError(context, 503, "stopping", "API is stopping.", requestId); return; }
                var remote = context.Connection.RemoteIpAddress;
                if (remote is null || !IPAddress.IsLoopback(remote)) { await WriteError(context, 403, "loopback_only", "Only loopback clients are accepted.", requestId); return; }
                var expectedHost = $"127.0.0.1:{context.Connection.LocalPort}";
                if (!StringComparer.OrdinalIgnoreCase.Equals(context.Request.Host.Value, expectedHost))
                { await WriteError(context, 403, "invalid_host", "Unexpected Host header.", requestId); return; }
                if (context.Request.Method.Equals("OPTIONS", StringComparison.OrdinalIgnoreCase))
                { await WriteError(context, 405, "method_not_allowed", "CORS preflight is not supported.", requestId); return; }
                if (!HasValidBearer(context.Request.Headers.Authorization))
                { await WriteError(context, 401, "unauthorized", "A valid Bearer token is required.", requestId); return; }
                if (context.Request.Headers.ContainsKey("Cookie"))
                { await WriteError(context, 403, "cookie_auth_forbidden", "Cookie authentication is not supported.", requestId); return; }
                if (!context.Request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                {
                    var origin = context.Request.Headers.Origin.ToString();
                    if (origin.Length != 0 && !StringComparer.OrdinalIgnoreCase.Equals(origin, _endpoint))
                    { await WriteError(context, 403, "cross_site_forbidden", "Cross-site state-changing requests are forbidden.", requestId); return; }
                    if (StringComparer.OrdinalIgnoreCase.Equals(context.Request.Headers["Sec-Fetch-Site"], "cross-site")
                        || StringComparer.OrdinalIgnoreCase.Equals(context.Request.Headers["Sec-Fetch-Site"], "same-site"))
                    { await WriteError(context, 403, "cross_site_forbidden", "Cross-site state-changing requests are forbidden.", requestId); return; }
                    if (!context.Request.HasJsonContentType())
                    { await WriteError(context, 415, "json_required", "State-changing endpoints require application/json.", requestId); return; }
                }
                if (context.Request.ContentLength is > 64 * 1024)
                { await WriteError(context, 413, "body_too_large", "Request body exceeds 64 KiB.", requestId); return; }
                if (!context.Request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase))
                {
                    var key = context.Request.Headers["Idempotency-Key"].ToString();
                    if (key.Length is < 16 or > 128 || key.Any(character => !char.IsAsciiLetterOrDigit(character) && character is not '.' && character is not '_' && character is not '-'))
                    { await WriteError(context, 400, "idempotency_key_required", "Mutating requests require a unique 16-128 character Idempotency-Key.", requestId); return; }
                    if (_usedIdempotencyKeys.Count >= 4096)
                    { await WriteError(context, 429, "idempotency_capacity", "Restart the application after completing retained operation keys.", requestId); return; }
                    MemoryStream requestBody;
                    try
                    {
                        context.Request.EnableBuffering(bufferThreshold: 64 * 1024, bufferLimit: 64 * 1024);
                        requestBody = new MemoryStream();
                        await context.Request.Body.CopyToAsync(requestBody, context.RequestAborted);
                    }
                    catch (BadHttpRequestException)
                    { await WriteError(context, 413, "body_too_large", "Request body exceeds 64 KiB.", requestId); return; }
                    catch (IOException) when (!context.RequestAborted.IsCancellationRequested)
                    { await WriteError(context, 413, "body_too_large", "Request body exceeds 64 KiB.", requestId); return; }
                    using (requestBody)
                    {
                        context.Request.Body.Position = 0;
                        var requestSignature = SHA256.HashData(Encoding.UTF8.GetBytes(
                            context.Request.Method + "\n" + context.Request.Path + context.Request.QueryString + "\n" + Convert.ToBase64String(requestBody.ToArray())));
                        if (!_usedIdempotencyKeys.TryAdd(key, requestSignature))
                        {
                            var same = _usedIdempotencyKeys.TryGetValue(key, out var existing)
                                && CryptographicOperations.FixedTimeEquals(existing, requestSignature);
                            await WriteError(context, 409, same ? "duplicate_operation" : "idempotency_conflict",
                                same ? "This operation key was already consumed; inspect state before issuing a new operation." : "Idempotency-Key was already used for a different request.", requestId);
                            return;
                        }
                        // Bind-time defaults would silently turn an omitted field into 0 V / 0 A.
                        // Keep the raw document so every route can require the properties it declares.
                        try
                        {
                            using var document = JsonDocument.Parse(requestBody.ToArray());
                            context.Items[BodyKey] = document.RootElement.Clone();
                        }
                        catch (JsonException)
                        { await WriteError(context, 400, "invalid_json", "Request JSON is invalid.", requestId); return; }
                    }
                }
                if (!await _requestGate.WaitAsync(0, context.RequestAborted))
                { await WriteError(context, 429, "too_many_requests", "The local API is at its concurrent request limit.", requestId); return; }
                var clientAborted = context.RequestAborted;
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(clientAborted, _shutdown.Token);
                timeout.CancelAfter(_requestTimeout);
                context.RequestAborted = timeout.Token;
                try { await next(); }
                catch (ApiRequestException exception) { await WriteError(context, exception.StatusCode, exception.Code, exception.Message, requestId); }
                catch (TimeoutException)
                {
                    context.RequestAborted = clientAborted;
                    if (!clientAborted.IsCancellationRequested)
                        await WriteError(context, 504, "operation_unknown", "Operation timed out; device state may be unknown. Do not retry automatically.", requestId);
                }
                catch (OperationCanceledException) when (_stopping && !clientAborted.IsCancellationRequested)
                {
                    context.RequestAborted = clientAborted;
                    await WriteError(context, 503, "stopping", "API is stopping; an in-flight operation may be unconfirmed. Inspect state before any further write.", requestId);
                }
                catch (OperationCanceledException) when (timeout.IsCancellationRequested)
                {
                    context.RequestAborted = clientAborted;
                    if (!clientAborted.IsCancellationRequested)
                        await WriteError(context, 504, "operation_unknown", "Operation timed out; device state may be unknown. Do not retry automatically.", requestId);
                }
                catch (Microsoft.AspNetCore.Http.BadHttpRequestException exception)
                { await WriteError(context, exception.StatusCode, "invalid_request", "Request could not be parsed.", requestId); }
                catch (JsonException)
                { await WriteError(context, 400, "invalid_json", "Request JSON is invalid.", requestId); }
                catch
                { await WriteError(context, 500, "internal_error", "The request failed. Consult the application status; no details are exposed.", requestId); }
                finally
                {
                    context.RequestAborted = clientAborted;
                    _requestGate.Release();
                }
            }
            catch (Exception) when (!context.Response.HasStarted)
            {
                await WriteError(context, 500, "internal_error", "The request failed.", requestId);
            }
        });
    }

    private bool HasValidBearer(string? authorization)
    {
        if (string.IsNullOrEmpty(authorization) || !authorization.StartsWith("Bearer ", StringComparison.Ordinal)) return false;
        var supplied = authorization[7..];
        if (supplied.Length != _token.Length || supplied.Any(character => !Uri.IsHexDigit(character))) return false;
        var candidate = SHA256.HashData(Encoding.ASCII.GetBytes(supplied));
        return CryptographicOperations.FixedTimeEquals(candidate, _tokenHash);
    }

    private async Task<IResult> ReplyAsync<T>(Task<T> operation, CancellationToken token)
    {
        var id = Interlocked.Increment(ref _operationSequence);
        _backendOperations[id] = operation;
        try
        {
            // A deadline must not turn a late, cancellation-ignoring backend result
            // into confirmed HTTP success. The backend still owns its write lease.
            var result = await operation.WaitAsync(token).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            return Results.Ok(result);
        }
        finally
        {
            if (operation.IsCompleted) _backendOperations.TryRemove(id, out _);
            else _ = ObserveLateOperationAsync(id, operation);
        }
    }

    private async Task ObserveLateOperationAsync(long id, Task operation)
    {
        try { await operation.ConfigureAwait(false); }
        catch { /* Observe only: an unknown write is never replayed or reported successful. */ }
        finally { _backendOperations.TryRemove(id, out _); }
    }

    private void MapRoutes(WebApplication app)
    {
        app.MapGet("/openapi.json", () => Results.Text(OpenApiDocument.Json, "application/json", Encoding.UTF8));
        app.MapGet("/api/v1/state", async (CancellationToken ct) => await ReplyAsync(_backend.GetStateAsync(ct), ct));
        app.MapGet("/api/v1/telemetry/latest", async (CancellationToken ct) => await ReplyAsync(_backend.GetLatestTelemetryAsync(ct), ct));
        app.MapGet("/api/v1/telemetry/samples", async (HttpRequest request, CancellationToken ct) =>
        {
            var cursor = ParseLong(request.Query["cursor"], 0, long.MaxValue, "cursor", 0);
            var limit = (int)ParseLong(request.Query["limit"], 1, 2000, "limit", 200);
            Guid? epoch = null;
            if (request.Query.TryGetValue("epoch", out var rawEpoch) && !Guid.TryParse(rawEpoch, out var parsed))
                throw ApiRequestException.Invalid("epoch must be a GUID.");
            else if (request.Query.TryGetValue("epoch", out rawEpoch)) epoch = Guid.Parse(rawEpoch!);
            return await ReplyAsync(_backend.GetTelemetrySamplesAsync(cursor, limit, epoch, ct), ct);
        });
        app.MapGet("/api/v1/dp200/settings", async (HttpRequest request, CancellationToken ct) =>
            await ReplyAsync(_backend.ReadDp200SettingsAsync(Dp200Session(request), ct), ct));
        app.MapGet("/api/v1/dp200/presets", async (HttpRequest request, CancellationToken ct) =>
            await ReplyAsync(_backend.ReadDp200PresetsAsync(Dp200Session(request), ct), ct));
        app.MapPut("/api/v1/dp200/settings", async (HttpContext context, CancellationToken ct) =>
        {
            var (session, revision, _, patch) = Dp200Body(context, false);
            RequireOnly(patch, "overpowerDeciwatts", "overheatCelsius", "reverseProtectionEnabled",
                "backlightLevel", "screenOffLevel", "volumeLevel", "autoOutputEnabled", "panelLocked");
            var changes = new ApiDp200Patch(OptionalInteger(patch, "overpowerDeciwatts"),
                OptionalInteger(patch, "overheatCelsius"), OptionalBoolean(patch, "reverseProtectionEnabled"),
                OptionalInteger(patch, "backlightLevel"), OptionalInteger(patch, "screenOffLevel"), OptionalInteger(patch, "volumeLevel"),
                OptionalBoolean(patch, "autoOutputEnabled"), OptionalBoolean(patch, "panelLocked"));
            changes.Validate();
            return await ReplyAsync(_backend.WriteDp200SettingsAsync(Guid.NewGuid(), session, revision, changes, ct), ct);
        });
        app.MapPut("/api/v1/dp200/presets", async (HttpContext context, CancellationToken ct) =>
        {
            var (session, revision, body, patch) = Dp200Body(context, true);
            var index = RequiredInteger(body, "index");
            RequireOnly(patch, "setMillivolts", "setMilliamps", "ovpMillivolts", "ocpMilliamps");
            var changes = new ApiDp200PresetPatch(OptionalInteger(patch, "setMillivolts"), OptionalInteger(patch, "setMilliamps"),
                OptionalInteger(patch, "ovpMillivolts"), OptionalInteger(patch, "ocpMilliamps"));
            changes.Validate(index);
            return await ReplyAsync(_backend.WriteDp200PresetAsync(Guid.NewGuid(), session, revision, index, changes, ct), ct);
        });
        app.MapPost("/api/v1/dp200/presets/{index:int}/select", async (HttpContext context, int index, CancellationToken ct) =>
        {
            var (session, revision, _) = Dp200RevisionBody(context);
            if (index is < 0 or > 9) throw ApiRequestException.Invalid("Preset group must be between 0 and 9.");
            return await ReplyAsync(_backend.SelectDp200PresetAsync(Guid.NewGuid(), session, revision, index, ct), ct);
        });
        app.MapPost("/api/v1/dp200/statistics/clear", async (HttpContext context, CancellationToken ct) =>
        {
            if (context.Request.Query.Count != 0) throw ApiRequestException.Invalid("Query parameters are not allowed.");
            var body = RequireExactBody(context, "expectedSessionId");
            var session = RequiredString(body, "expectedSessionId");
            ValidateSessionId(session);
            return await ReplyAsync(_backend.ClearDp200StatisticsAsync(Guid.NewGuid(), session, ct), ct);
        });
        app.MapGet("/api/v1/dp200/details", async (HttpRequest request, CancellationToken ct) =>
            await ReplyAsync(_backend.ReadDp200DetailsAsync(Dp200Session(request), ct), ct));
        app.MapGet("/api/v1/dp200/bluetooth-name", async (HttpRequest request, CancellationToken ct) =>
            await ReplyAsync(_backend.ReadDp200BluetoothNameAsync(Dp200Session(request), ct), ct));
        app.MapPut("/api/v1/dp200/bluetooth-name", async (HttpContext context, CancellationToken ct) =>
        {
            var (session, revision, body) = Dp200RevisionBody(context, "name");
            var name = RequiredString(body, "name");
            return await ReplyAsync(_backend.WriteDp200BluetoothNameAsync(Guid.NewGuid(), session, revision, name, ct), ct);
        });
        app.MapGet("/api/v1/settings", async (CancellationToken ct) => await ReplyAsync(_backend.GetSettingsAsync(ct), ct));
        app.MapGet("/api/v1/automation", async (CancellationToken ct) => await ReplyAsync(_backend.GetAutomationAsync(ct), ct));
        app.MapGet("/api/v1/automation/programs", async (HttpRequest request, CancellationToken ct) =>
        {
            RequireNoQuery(request);
            return await ReplyAsync(_backend.GetAutomationProgramsAsync(ct), ct);
        });
        app.MapPut("/api/v1/automation/programs/sequence", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            return await ReplyAsync(_backend.UpdateSequenceProgramAsync(ParseSequenceProgram(RequireBody(context)), ct), ct);
        });
        app.MapPut("/api/v1/automation/programs/sweep", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            return await ReplyAsync(_backend.UpdateSweepProgramAsync(ParseSweepProgram(RequireBody(context)), ct), ct);
        });
        app.MapPut("/api/v1/automation/programs/timer", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            return await ReplyAsync(_backend.UpdateTimerProgramAsync(ParseTimerProgram(RequireBody(context)), ct), ct);
        });
        app.MapPost("/api/v1/automation/run", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "expectedSessionId", "program");
            var sessionId = RequiredString(body, "expectedSessionId");
            ValidateSessionId(sessionId);
            var program = RequiredString(body, "program");
            if (program is not ("sequence" or "sweep" or "timer"))
                throw ApiRequestException.Invalid("program must be 'sequence', 'sweep' or 'timer'.");
            return await ReplyAsync(_backend.StartAutomationAsync(Guid.NewGuid(), sessionId, program, ct), ct);
        });
        app.MapPost("/api/v1/automation/stop", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "expectedSessionId");
            var sessionId = RequiredString(body, "expectedSessionId");
            ValidateSessionId(sessionId);
            return await ReplyAsync(_backend.StopAutomationAsync(Guid.NewGuid(), sessionId, ct), ct);
        });
        app.MapGet("/api/v1/replay/files", async (HttpRequest request, CancellationToken ct) =>
        {
            RequireNoQuery(request);
            return await ReplyAsync(_backend.GetReplayFilesAsync(ct), ct);
        });
        app.MapPost("/api/v1/replay/start", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "fileName");
            return await ReplyAsync(_backend.StartReplayAsync(Guid.NewGuid(), RequiredString(body, "fileName"), ct), ct);
        });
        app.MapPost("/api/v1/replay/stop", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            RequireEmptyObject(context);
            return await ReplyAsync(_backend.StopReplayAsync(Guid.NewGuid(), ct), ct);
        });
        app.MapGet("/api/v1/ble/devices", async (CancellationToken ct) => await ReplyAsync(_backend.GetDevicesAsync(ct), ct));
        app.MapPost("/api/v1/ble/connect", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "address");
            var address = RequiredString(body, "address");
            if (address.Length != 12 || address.Any(character =>
                character is not (>= '0' and <= '9') and not (>= 'A' and <= 'F')))
                throw ApiRequestException.Invalid("address must be a 12-character uppercase hexadecimal BLE address from /api/v1/ble/devices.");
            return await ReplyAsync(_backend.ConnectDeviceAsync(Guid.NewGuid(), address, ct), ct);
        });
        app.MapPost("/api/v1/ble/disconnect", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "expectedSessionId");
            var sessionId = RequiredString(body, "expectedSessionId");
            ValidateSessionId(sessionId);
            return await ReplyAsync(_backend.DisconnectSessionAsync(Guid.NewGuid(), sessionId, ct), ct);
        });
        app.MapGet("/api/v1/logs", async (HttpRequest request, CancellationToken ct) =>
        {
            var limit = (int)ParseLong(request.Query["limit"], 1, 200, "limit", 100);
            return await ReplyAsync(_backend.GetLogsAsync(limit, ct), ct);
        });
        app.MapPost("/api/v1/simulation/start", async (HttpContext context, CancellationToken ct) =>
        {
            RequireEmptyObject(context);
            return await ReplyAsync(_backend.StartSimulationAsync(Guid.NewGuid(), ct), ct);
        });
        // Each mutating route reads the already-parsed document directly. Model binding would
        // accept an omitted property as 0 / false and turn a typo into a real device write.
        app.MapPut("/api/v1/control/output", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId", "enabled");
            return await ReplyAsync(_backend.SetOutputAsync(Guid.NewGuid(),
                RequiredString(body, "expectedSessionId"), RequiredBoolean(body, "enabled"), ct), ct);
        });
        app.MapPost("/api/v1/control/emergency-stop", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "expectedSessionId");
            var sessionId = RequiredString(body, "expectedSessionId");
            ValidateSessionId(sessionId);
            return await ReplyAsync(_backend.EmergencyStopAsync(Guid.NewGuid(), sessionId, ct), ct);
        });
        app.MapPut("/api/v1/control/setpoints", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId", "voltage", "current");
            return await ReplyAsync(_backend.SetSetpointsAsync(Guid.NewGuid(),
                RequiredString(body, "expectedSessionId"), RequiredNumber(body, "voltage"),
                RequiredNumber(body, "current"), ct), ct);
        });
        app.MapPut("/api/v1/control/limits", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId", "ovp", "ocp", "opp");
            return await ReplyAsync(_backend.SetLimitsAsync(Guid.NewGuid(), RequiredString(body, "expectedSessionId"),
                RequiredNumber(body, "ovp"), RequiredNumber(body, "ocp"), RequiredNumber(body, "opp"), ct), ct);
        });
        app.MapPost("/api/v1/control/fault/clear", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId");
            return await ReplyAsync(_backend.ClearFaultAsync(Guid.NewGuid(), RequiredString(body, "expectedSessionId"), ct), ct);
        });
        app.MapPost("/api/v1/ble/scan/start", async (HttpContext context, CancellationToken ct) =>
        {
            RequireEmptyObject(context);
            return await ReplyAsync(_backend.StartScanAsync(Guid.NewGuid(), ct), ct);
        });
        app.MapPost("/api/v1/ble/scan/stop", async (HttpContext context, CancellationToken ct) =>
        {
            RequireEmptyObject(context);
            return await ReplyAsync(_backend.StopScanAsync(Guid.NewGuid(), ct), ct);
        });
        app.MapPost("/api/v1/recording/start", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId");
            return await ReplyAsync(_backend.StartRecordingAsync(Guid.NewGuid(), RequiredString(body, "expectedSessionId"), ct), ct);
        });
        app.MapPost("/api/v1/recording/stop", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId");
            return await ReplyAsync(_backend.StopRecordingAsync(Guid.NewGuid(), RequiredString(body, "expectedSessionId"), ct), ct);
        });
        app.MapPut("/api/v1/settings/refresh", async (HttpContext context, CancellationToken ct) =>
        {
            var body = RequireObject(context, "meterIndex", "waveIndex");
            return await ReplyAsync(_backend.SetRefreshAsync(RequiredInteger(body, "meterIndex"),
                RequiredInteger(body, "waveIndex"), ct), ct);
        });
        app.MapPut("/api/v1/settings/presets/{index:int}", async (HttpContext context, int index, CancellationToken ct) =>
        {
            var body = RequireObject(context, "name", "voltage", "current", "enabled");
            return await ReplyAsync(_backend.UpdatePresetAsync(index, new ApiPresetUpdateRequest(
                RequiredString(body, "name"), RequiredNumber(body, "voltage"),
                RequiredNumber(body, "current"), RequiredBoolean(body, "enabled")), ct), ct);
        });
        app.MapPost("/api/v1/settings/presets/{index:int}/apply", async (HttpContext context, int index, CancellationToken ct) =>
        {
            var body = RequireObject(context, "expectedSessionId");
            return await ReplyAsync(_backend.ApplyPresetAsync(Guid.NewGuid(), RequiredString(body, "expectedSessionId"), index, ct), ct);
        });
        app.MapPost("/api/v1/settings/save", async (HttpContext context, CancellationToken ct) =>
        {
            RequireEmptyObject(context);
            return await ReplyAsync(_backend.SaveSettingsAsync(ct), ct);
        });
        app.MapGet("/api/v1/trigger/config", async (HttpRequest request, CancellationToken ct) =>
        {
            RequireNoQuery(request);
            return await ReplyAsync(_backend.GetTriggerConfigAsync(ct), ct);
        });
        app.MapPut("/api/v1/trigger/config", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var rules = ParseCaptureRuleSet(RequireBody(context));
            return await ReplyAsync(_backend.ConfigureTriggerAsync(Guid.NewGuid(), rules, ct), ct);
        });
        app.MapGet("/api/v1/trigger/status", async (HttpRequest request, CancellationToken ct) =>
        {
            RequireNoQuery(request);
            return await ReplyAsync(_backend.GetTriggerStatusAsync(ct), ct);
        });
        app.MapPost("/api/v1/trigger/arm", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "expectedSessionId");
            var sessionId = RequiredString(body, "expectedSessionId");
            ValidateSessionId(sessionId);
            return await ReplyAsync(_backend.ArmTriggerAsync(Guid.NewGuid(), sessionId, ct), ct);
        });
        app.MapPost("/api/v1/trigger/disarm", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "expectedSessionId");
            var sessionId = RequiredString(body, "expectedSessionId");
            ValidateSessionId(sessionId);
            return await ReplyAsync(_backend.DisarmTriggerAsync(Guid.NewGuid(), sessionId, ct), ct);
        });
        app.MapGet("/api/v1/trigger/captures", async (HttpRequest request, CancellationToken ct) =>
        {
            RequireNoQuery(request);
            return await ReplyAsync(_backend.GetTriggerCapturesAsync(ct), ct);
        });
        app.MapGet("/api/v1/trigger/samples", async (HttpRequest request, CancellationToken ct) =>
        {
            RequireQuery(request, "captureId", "cursor", "limit");
            var captureId = ParseGuid(RequiredQueryValue(request, "captureId"), "captureId");
            var cursorQuery = OptionalQueryValue(request, "cursor");
            var limitQuery = OptionalQueryValue(request, "limit");
            var cursor = cursorQuery is null ? 0 : (int)ParseLong(cursorQuery, 0, int.MaxValue, "cursor");
            var limit = limitQuery is null ? 200 : (int)ParseLong(limitQuery, 1, 2000, "limit");
            return await ReplyAsync(_backend.GetTriggerSamplesAsync(captureId, cursor, limit, ct), ct);
        });
        app.MapPost("/api/v1/trigger/save", async (HttpContext context, CancellationToken ct) =>
        {
            RequireNoQuery(context.Request);
            var body = RequireExactBody(context, "captureId");
            var captureId = ParseGuid(RequiredString(body, "captureId"), "captureId");
            return await ReplyAsync(_backend.SaveTriggerCaptureAsync(Guid.NewGuid(), captureId, ct), ct);
        });
    }

    private static JsonElement RequireBody(HttpContext context)
    {
        if (context.Items[BodyKey] is not JsonElement body || body.ValueKind != JsonValueKind.Object)
            throw ApiRequestException.Invalid("Request body must be a JSON object.");
        return body;
    }

    private static JsonElement RequireExactBody(HttpContext context, params string[] properties) =>
        RequireExactObject(RequireBody(context), properties);

    private static JsonElement RequireExactObject(JsonElement value, params string[] properties)
    {
        if (value.ValueKind != JsonValueKind.Object) throw ApiRequestException.Invalid("Expected a JSON object.");
        var allowed = new HashSet<string>(properties, StringComparer.Ordinal);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in value.EnumerateObject())
            if (!allowed.Contains(item.Name) || !seen.Add(item.Name))
                throw ApiRequestException.Invalid("Unexpected or duplicate property.");
        foreach (var property in properties)
            if (!seen.Contains(property) || value.GetProperty(property).ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
                throw ApiRequestException.Invalid($"Missing required property '{property}'.");
        return value;
    }

    private static CaptureRuleSet ParseCaptureRuleSet(JsonElement body)
    {
        var root = RequireExactObject(body, "matchMode", "conditions", "preTriggerSeconds", "postTriggerSeconds", "singleShot", "autoSave");
        var conditions = root.GetProperty("conditions");
        if (conditions.ValueKind != JsonValueKind.Array)
            throw ApiRequestException.Invalid("Property 'conditions' must be an array.");
        var parsedConditions = new List<CaptureCondition>();
        foreach (var condition in conditions.EnumerateArray())
        {
            var item = RequireExactObject(condition, "signal", "comparison", "threshold", "upperThreshold", "durationMilliseconds", "enabled");
            parsedConditions.Add(new CaptureCondition(
                RequiredEnum<CaptureSignal>(item, "signal"),
                RequiredEnum<CaptureComparison>(item, "comparison"),
                RequiredNumber(item, "threshold"),
                RequiredNumber(item, "upperThreshold"),
                RequiredInteger(item, "durationMilliseconds"),
                RequiredBoolean(item, "enabled")));
        }
        var rules = new CaptureRuleSet(
            RequiredEnum<CaptureMatchMode>(root, "matchMode"),
            parsedConditions,
            RequiredNumber(root, "preTriggerSeconds"),
            RequiredNumber(root, "postTriggerSeconds"),
            RequiredBoolean(root, "singleShot"),
            RequiredBoolean(root, "autoSave"));
        try { rules.Validate(); }
        catch (Exception exception) when (exception is ArgumentException or InvalidOperationException)
        { throw ApiRequestException.Invalid("CaptureRuleSet contains an invalid value."); }
        return rules;
    }

    private static ApiSequenceProgram ParseSequenceProgram(JsonElement body)
    {
        var root = RequireExactObject(body, "loop", "loopCount", "outputOffAtEnd", "groups");
        var groupsElement = root.GetProperty("groups");
        if (groupsElement.ValueKind != JsonValueKind.Array || groupsElement.GetArrayLength() > 1_000)
            throw ApiRequestException.Invalid("groups must be an array containing at most 1000 groups.");
        var groups = new List<ApiSequenceGroup>();
        var stepCount = 0;
        foreach (var groupElement in groupsElement.EnumerateArray())
        {
            var group = RequireExactObject(groupElement, "name", "repeatCount", "steps");
            var stepsElement = group.GetProperty("steps");
            if (stepsElement.ValueKind != JsonValueKind.Array)
                throw ApiRequestException.Invalid("group.steps must be an array.");
            stepCount = checked(stepCount + stepsElement.GetArrayLength());
            if (stepCount > 10_000) throw ApiRequestException.Invalid("Sequence contains more than 10000 authored steps.");
            var steps = new List<ApiSequenceStep>();
            foreach (var stepElement in stepsElement.EnumerateArray())
            {
                var step = RequireExactObjectAllowNull(stepElement, "name", "voltage", "current", "output", "dwellSeconds");
                steps.Add(new ApiSequenceStep(RequiredString(step, "name"), RequiredNullableNumber(step, "voltage"),
                    RequiredNullableNumber(step, "current"), RequiredNullableBoolean(step, "output"),
                    RequiredNumber(step, "dwellSeconds")));
            }
            groups.Add(new ApiSequenceGroup(RequiredString(group, "name"), RequiredInteger(group, "repeatCount"), steps));
        }
        return new ApiSequenceProgram(RequiredBoolean(root, "loop"), RequiredInteger(root, "loopCount"),
            RequiredBoolean(root, "outputOffAtEnd"), groups);
    }

    private static ApiSweepProgram ParseSweepProgram(JsonElement body)
    {
        var root = RequireExactObject(body, "target", "start", "stop", "step", "dwellSeconds", "outputOffAtEnd");
        return new ApiSweepProgram(RequiredString(root, "target"), RequiredNumber(root, "start"),
            RequiredNumber(root, "stop"), RequiredNumber(root, "step"), RequiredNumber(root, "dwellSeconds"),
            RequiredBoolean(root, "outputOffAtEnd"));
    }

    private static ApiTimerProgram ParseTimerProgram(JsonElement body)
    {
        var root = RequireExactObject(body, "totalSeconds", "outputOffAtEnd");
        return new ApiTimerProgram(RequiredNumber(root, "totalSeconds"), RequiredBoolean(root, "outputOffAtEnd"));
    }

    private static JsonElement RequireExactObjectAllowNull(JsonElement value, params string[] properties)
    {
        if (value.ValueKind != JsonValueKind.Object) throw ApiRequestException.Invalid("Expected a JSON object.");
        var allowed = new HashSet<string>(properties, StringComparer.Ordinal);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in value.EnumerateObject())
            if (!allowed.Contains(item.Name) || !seen.Add(item.Name))
                throw ApiRequestException.Invalid("Unexpected or duplicate property.");
        foreach (var property in properties)
            if (!seen.Contains(property)) throw ApiRequestException.Invalid($"Missing required property '{property}'.");
        return value;
    }

    private static double? RequiredNullableNumber(JsonElement body, string property)
    {
        var value = body.GetProperty(property);
        if (value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var number) || !double.IsFinite(number))
            throw ApiRequestException.Invalid($"Property '{property}' must be null or a finite number.");
        return number;
    }

    private static bool? RequiredNullableBoolean(JsonElement body, string property)
    {
        var value = body.GetProperty(property);
        if (value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw ApiRequestException.Invalid($"Property '{property}' must be null or a boolean.");
        return value.GetBoolean();
    }

    private static TEnum RequiredEnum<TEnum>(JsonElement body, string property) where TEnum : struct, Enum
    {
        var value = body.GetProperty(property);
        if (value.ValueKind != JsonValueKind.String)
            throw ApiRequestException.Invalid($"Property '{property}' must be a PascalCase enum name.");
        var text = value.GetString();
        if (text is null || !Enum.GetNames<TEnum>().Contains(text, StringComparer.Ordinal)
            || !Enum.TryParse<TEnum>(text, ignoreCase: false, out var parsed))
            throw ApiRequestException.Invalid($"Property '{property}' is not a valid PascalCase enum name.");
        return parsed;
    }

    private static void ValidateSessionId(string sessionId)
    {
        if (sessionId.Length != 32 || !Guid.TryParseExact(sessionId, "N", out _))
            throw ApiRequestException.Invalid("expectedSessionId must be the current session identifier from /api/v1/state.");
    }

    private static Guid ParseGuid(string? value, string name)
    {
        if (!Guid.TryParse(value, out var id) || id == Guid.Empty)
            throw ApiRequestException.Invalid($"{name} must be a non-empty GUID.");
        return id;
    }

    private static void RequireNoQuery(HttpRequest request)
    {
        if (request.Query.Count != 0) throw ApiRequestException.Invalid("Query parameters are not allowed.");
    }

    private static void RequireQuery(HttpRequest request, params string[] allowed)
    {
        foreach (var pair in request.Query)
        {
            if (!allowed.Contains(pair.Key, StringComparer.Ordinal))
                throw ApiRequestException.Invalid("Unexpected query parameter.");
            if (pair.Value.Count != 1)
                throw ApiRequestException.Invalid("Duplicate query parameters are not allowed.");
        }
    }

    private static string RequiredQueryValue(HttpRequest request, string name)
    {
        if (!request.Query.TryGetValue(name, out var values) || values.Count != 1 || string.IsNullOrEmpty(values[0]))
            throw ApiRequestException.Invalid($"Query parameter '{name}' is required exactly once.");
        return values[0]!;
    }

    private static string? OptionalQueryValue(HttpRequest request, string name)
    {
        if (!request.Query.TryGetValue(name, out var values)) return null;
        if (values.Count != 1) throw ApiRequestException.Invalid($"Query parameter '{name}' must appear once.");
        return values[0];
    }

    private static string Dp200Session(HttpRequest request)
    {
        var query = request.Query;
        if (query.Count != 1 || query.Keys.Single() != "expectedSessionId" || query["expectedSessionId"].Count != 1
            || !Guid.TryParseExact(query["expectedSessionId"][0], "N", out _) || query["expectedSessionId"][0]!.Length != 32)
            throw ApiRequestException.Invalid("Supply exactly one expectedSessionId from the current state.");
        return query["expectedSessionId"][0]!;
    }

    private static (string Session, string Revision, JsonElement Body, JsonElement Patch) Dp200Body(HttpContext context, bool preset)
    {
        if (context.Request.Query.Count != 0) throw ApiRequestException.Invalid("Query parameters are not allowed.");
        string[] keys = preset ? ["expectedSessionId", "expectedRevision", "index", "patch"]
            : ["expectedSessionId", "expectedRevision", "patch"];
        var body = RequireObject(context, keys);
        RequireOnly(body, keys);
        var session = RequiredString(body, "expectedSessionId");
        var revision = RequiredString(body, "expectedRevision");
        if (session.Length != 32 || !Guid.TryParseExact(session, "N", out _)
            || revision.Length != 32 || !Guid.TryParseExact(revision, "N", out _))
            throw ApiRequestException.Invalid("Use the exact sessionId and revision from the DP200 snapshot.");
        return (session, revision, body, body.GetProperty("patch"));
    }

    private static (string Session, string Revision, JsonElement Body) Dp200RevisionBody(HttpContext context, params string[] extraProperties)
    {
        if (context.Request.Query.Count != 0) throw ApiRequestException.Invalid("Query parameters are not allowed.");
        var keys = new[] { "expectedSessionId", "expectedRevision" }.Concat(extraProperties).ToArray();
        var body = RequireExactBody(context, keys);
        var session = RequiredString(body, "expectedSessionId");
        var revision = RequiredString(body, "expectedRevision");
        if (session.Length != 32 || !Guid.TryParseExact(session, "N", out _)
            || revision.Length != 32 || !Guid.TryParseExact(revision, "N", out _))
            throw ApiRequestException.Invalid("Use the exact sessionId and revision from the DP200 snapshot.");
        return (session, revision, body);
    }

    private static void RequireOnly(JsonElement value, params string[] allowed)
    {
        if (value.ValueKind != JsonValueKind.Object) throw ApiRequestException.Invalid("Expected a JSON object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in value.EnumerateObject())
            if (!allowed.Contains(item.Name, StringComparer.Ordinal) || !seen.Add(item.Name))
                throw ApiRequestException.Invalid("Unexpected or duplicate DP200 property.");
    }

    private static bool? OptionalBoolean(JsonElement patch, string property) =>
        patch.TryGetProperty(property, out _) ? RequiredBoolean(patch, property) : null;

    private static int? OptionalInteger(JsonElement patch, string property) =>
        patch.TryGetProperty(property, out _) ? RequiredInteger(patch, property) : null;

    /// <summary>Returns the parsed body only when every property the contract requires is present and non-null.</summary>
    private static JsonElement RequireObject(HttpContext context, params string[] properties)
    {
        if (context.Items[BodyKey] is not JsonElement body || body.ValueKind != JsonValueKind.Object)
            throw ApiRequestException.Invalid("Request body must be a JSON object.");
        foreach (var property in properties)
        {
            if (!body.TryGetProperty(property, out var value) || value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
                throw ApiRequestException.Invalid($"Missing required property '{property}'.");
        }
        return body;
    }

    /// <summary>Accepts only the empty object these no-argument routes declare in the contract.</summary>
    private static void RequireEmptyObject(HttpContext context)
    {
        var body = RequireObject(context);
        foreach (var property in body.EnumerateObject())
            throw ApiRequestException.Invalid($"Unexpected property '{property.Name}'.");
    }

    private static string RequiredString(JsonElement body, string property)
    {
        var value = body.GetProperty(property);
        if (value.ValueKind != JsonValueKind.String) throw ApiRequestException.Invalid($"Property '{property}' must be a string.");
        var text = value.GetString();
        if (string.IsNullOrEmpty(text)) throw ApiRequestException.Invalid($"Property '{property}' must not be empty.");
        return text;
    }

    private static double RequiredNumber(JsonElement body, string property)
    {
        var value = body.GetProperty(property);
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var number) || !double.IsFinite(number))
            throw ApiRequestException.Invalid($"Property '{property}' must be a finite number.");
        return number;
    }

    private static int RequiredInteger(JsonElement body, string property)
    {
        var value = body.GetProperty(property);
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var number))
            throw ApiRequestException.Invalid($"Property '{property}' must be an integer.");
        return number;
    }

    private static bool RequiredBoolean(JsonElement body, string property)
    {
        var value = body.GetProperty(property);
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw ApiRequestException.Invalid($"Property '{property}' must be a boolean.");
        return value.GetBoolean();
    }

    private static long ParseLong(string? value, long minimum, long maximum, string name, long? defaultValue = null)
    {
        if (string.IsNullOrEmpty(value) && defaultValue.HasValue) return defaultValue.Value;
        if (!long.TryParse(value, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsed)
            || parsed < minimum || parsed > maximum)
            throw ApiRequestException.Invalid($"{name} must be between {minimum} and {maximum}.");
        return parsed;
    }

    private static Task WriteError(HttpContext context, int status, string code, string message, string requestId)
    {
        if (context.Response.HasStarted) return Task.CompletedTask;
        context.Response.StatusCode = status;
        if (status is 413 or 429) context.Response.Headers["Connection"] = "close";
        return context.Response.WriteAsJsonAsync(new ApiErrorResponse(code, message, requestId), JsonOptions);
    }

    private static string FormatStartupFailure(Exception exception, int port) =>
        exception is IOException or System.Net.Sockets.SocketException
            ? $"Loopback listener port {port} could not be bound. Try again after releasing the port. ({exception.GetType().Name})"
            : $"Local API failed to start ({exception.GetType().Name}): {exception.Message}";

    public async ValueTask DisposeAsync() => await StopAsync().ConfigureAwait(false);
}

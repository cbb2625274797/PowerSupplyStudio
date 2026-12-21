using System.Text.Json;
using System.Windows;

namespace PowerSupplyStudio;

internal static class ElectronHostBootstrap
{
    private const string ReadyPrefix = "PSS_ELECTRON_BOOTSTRAP ";
    private const string ErrorPrefix = "PSS_ELECTRON_ERROR ";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    internal static void PublishReady(string endpoint, string token)
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected)
            throw new InvalidOperationException("Electron host requires redirected standard input and output.");
        if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttp
            || uri.Host != "127.0.0.1" || uri.Port is < 1 or > 65535 || uri.AbsolutePath != "/"
            || uri.Query.Length != 0 || uri.Fragment.Length != 0 || uri.UserInfo.Length != 0)
            throw new InvalidOperationException("API host did not provide a valid loopback endpoint.");
        if (token.Length != 64 || token.Any(character => !Uri.IsHexDigit(character)))
            throw new InvalidOperationException("API host did not provide a valid process token.");

        Console.Out.WriteLine(ReadyPrefix + JsonSerializer.Serialize(new BootstrapMessage(endpoint, token), JsonOptions));
        Console.Out.Flush();
    }

    internal static void PublishFailure(string code)
    {
        if (!Console.IsOutputRedirected) return;
        Console.Out.WriteLine(ErrorPrefix + JsonSerializer.Serialize(new FailureMessage(code), JsonOptions));
        Console.Out.Flush();
    }

    internal static async Task WaitForParentShutdownAsync(Window window)
    {
        try
        {
            // Electron owns this private inherited pipe. EOF or any line means the parent is closing.
            _ = await Console.In.ReadLineAsync().ConfigureAwait(false);
        }
        catch
        {
            // A broken parent pipe is also a shutdown request.
        }

        var application = Application.Current;
        if (application is not null)
            await application.Dispatcher.InvokeAsync(window.Close);
    }

    private sealed record BootstrapMessage(string Endpoint, string Token);
    private sealed record FailureMessage(string Code);
}

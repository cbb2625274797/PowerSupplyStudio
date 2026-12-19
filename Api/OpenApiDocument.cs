using System.IO;
using System.Reflection;

namespace PowerSupplyStudio.Api;

internal static class OpenApiDocument
{
    private static readonly Lazy<string> Content = new(() =>
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("PowerSupplyStudio.Api.openapi.json")
            ?? throw new InvalidOperationException("OpenAPI contract resource is missing.");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    });

    public static string Json => Content.Value;
}

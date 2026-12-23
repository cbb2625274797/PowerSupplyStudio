using System.IO;

namespace PowerSupplyStudio;

internal enum DesktopTool { Device, Simulation, Log }

internal static class ElectronToolPipe
{
    // The inherited stdin is a lifetime signal, not a text or data channel. Match
    // bytes before decoding so BOMs, CRLF, NULs and malformed text cannot alias LF lines.
    internal static void Listen(Stream input, Action<DesktopTool> open)
    {
        Span<byte> buffer = stackalloc byte[256];
        Span<byte> line = stackalloc byte["open-simulation-tools"u8.Length];
        var length = 0;
        while (true)
        {
            int count;
            try { count = input.Read(buffer); }
            catch (IOException) { return; }
            catch (ObjectDisposedException) { return; }
            if (count == 0) return; // EOF, including a truncated final line

            foreach (var value in buffer[..count])
            {
                if (value != '\n')
                {
                    // Saturate at one byte over the longest command until the next LF.
                    if (length < line.Length) line[length] = value;
                    if (length <= line.Length) length++;
                    continue;
                }

                if (length == 0) return; // original parent shutdown line
                if (length <= line.Length)
                {
                    var command = line[..length];
                    if (command.SequenceEqual("open-device-tools"u8)) open(DesktopTool.Device);
                    else if (command.SequenceEqual("open-simulation-tools"u8)) open(DesktopTool.Simulation);
                    else if (command.SequenceEqual("open-log-tools"u8)) open(DesktopTool.Log);
                }
                length = 0;
            }
        }
    }
}

using System.Collections.Concurrent;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Advertisement;

namespace PowerSupplyStudio.Bluetooth;

public sealed record BleAdvertisement(
    ulong Address,
    string Name,
    short Rssi,
    BluetoothAddressType AddressType,
    DateTimeOffset LastSeenUtc)
{
    public string AddressText => Address.ToString("X12");
}

public interface IBleDiscoveryService : IDisposable
{
    event Action<BleAdvertisement>? DeviceObserved;
    event Action<BluetoothLEAdvertisementWatcherStatus>? StatusChanged;
    BluetoothLEAdvertisementWatcherStatus Status { get; }
    IReadOnlyList<BleAdvertisement> Snapshot();
    void Start();
    void Stop();
}

public sealed class BleDiscoveryService : IBleDiscoveryService
{
    private readonly BluetoothLEAdvertisementWatcher _watcher;
    private readonly ConcurrentDictionary<ulong, BleAdvertisement> _devices = new();
    private int _disposed;

    public event Action<BleAdvertisement>? DeviceObserved;
    public event Action<BluetoothLEAdvertisementWatcherStatus>? StatusChanged;

    public BluetoothLEAdvertisementWatcherStatus Status => _watcher.Status;

    public BleDiscoveryService()
    {
        _watcher = new BluetoothLEAdvertisementWatcher
        {
            ScanningMode = BluetoothLEScanningMode.Active
        };
        _watcher.Received += OnReceived;
        _watcher.Stopped += OnStopped;
    }

    public IReadOnlyList<BleAdvertisement> Snapshot() =>
        _devices.Values
            .OrderByDescending(device => device.Rssi)
            .ThenBy(device => device.Name, StringComparer.OrdinalIgnoreCase)
            .ToArray();

    public void Start()
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (_watcher.Status is BluetoothLEAdvertisementWatcherStatus.Started
            or BluetoothLEAdvertisementWatcherStatus.Created)
        {
            _watcher.Start();
        }
    }

    public void Stop()
    {
        if (Volatile.Read(ref _disposed) == 0
            && _watcher.Status == BluetoothLEAdvertisementWatcherStatus.Started)
        {
            _watcher.Stop();
        }
    }

    public void Clear() => _devices.Clear();

    private void OnReceived(BluetoothLEAdvertisementWatcher sender, BluetoothLEAdvertisementReceivedEventArgs args)
    {
        var address = args.BluetoothAddress;
        var now = DateTimeOffset.UtcNow;
        var name = args.Advertisement.LocalName;
        var rssi = args.RawSignalStrengthInDBm;
        var next = new BleAdvertisement(address, name, rssi, args.BluetoothAddressType, now);
        var notify = false;

        _devices.AddOrUpdate(
            address,
            _ =>
            {
                notify = true;
                return next;
            },
            (_, previous) =>
            {
                // Active scanning can alternate named scan responses and nameless
                // advertisements. Keep the last name only within this scan.
                var current = string.IsNullOrWhiteSpace(name) ? next with { Name = previous.Name } : next;
                notify = !StringComparer.Ordinal.Equals(previous.Name, current.Name)
                    || Math.Abs(previous.Rssi - rssi) >= 3
                    || now - previous.LastSeenUtc >= TimeSpan.FromSeconds(1);
                return current;
            });

        if (notify)
        {
            DeviceObserved?.Invoke(next);
        }
    }

    private void OnStopped(BluetoothLEAdvertisementWatcher sender, BluetoothLEAdvertisementWatcherStoppedEventArgs args) =>
        StatusChanged?.Invoke(sender.Status);

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        _watcher.Received -= OnReceived;
        _watcher.Stopped -= OnStopped;
        if (_watcher.Status == BluetoothLEAdvertisementWatcherStatus.Started)
        {
            _watcher.Stop();
        }
    }
}

using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

public sealed partial class BleSession
{
    public Task<Dp200DeviceDetails> ReadDeviceDetailsAsync(CancellationToken cancellationToken = default) =>
        QueueDeviceRequest<Dp200DeviceDetails>(null, null, false, cancellationToken);

    public Task<Dp200DevicePresets> SelectDevicePresetAsync(Dp200DevicePresets displayed, int index,
        CancellationToken cancellationToken = default) =>
        throw new NotSupportedException("当前 BLE 会话不支持启用预设组，请使用 USB HID 连接。");

    public Task<string> ReadBluetoothNameAsync(CancellationToken cancellationToken = default) =>
        throw new NotSupportedException("当前 BLE 会话不支持读取蓝牙名称，请使用 USB HID 连接。");

    public Task WriteBluetoothNameAsync(string name, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException("当前 BLE 会话不支持修改蓝牙名称，请使用 USB HID 连接。");
}

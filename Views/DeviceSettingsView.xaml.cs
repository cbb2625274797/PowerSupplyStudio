using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio.Views;

public partial class DeviceSettingsView : UserControl
{
    public DeviceSettingsView()
    {
        InitializeComponent();
        IsVisibleChanged += (_, _) =>
        {
            if (DataContext is MainViewModel vm) vm.HardwarePanelVisible = IsVisible;
        };
        DataContextChanged += (_, e) =>
        {
            if (e.OldValue is MainViewModel previous) previous.HardwarePanelVisible = false;
            if (e.NewValue is MainViewModel current) current.HardwarePanelVisible = IsVisible;
        };
    }
}

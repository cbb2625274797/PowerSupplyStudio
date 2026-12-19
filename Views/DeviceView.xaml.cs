using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.Controls;

namespace PowerSupplyStudio.Views;

public partial class DeviceView : UserControl
{
    public DeviceView()
    {
        InitializeComponent();
        IsVisibleChanged += (_, e) =>
        {
            if (e.NewValue is true)
            {
                HudAnimation.Entrance(this, this);
            }
        };
    }
}

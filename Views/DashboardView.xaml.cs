using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.Controls;

namespace PowerSupplyStudio.Views;

public partial class DashboardView : UserControl
{
    private void ResetDraftClick(object sender, RoutedEventArgs args) =>
        (DataContext as ViewModels.MainViewModel)?.ResetDraft();

    public DashboardView()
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

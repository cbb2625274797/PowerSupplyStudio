using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio.Views;

public partial class TriggerCaptureView : UserControl
{
    public TriggerCaptureView()
    {
        InitializeComponent();
        IsVisibleChanged += OnVisibilityChanged;
        DataContextChanged += OnDataContextChanged;
    }

    private void OnVisibilityChanged(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (DataContext is MainViewModel viewModel)
            viewModel.TriggerCapturePanelVisible = IsVisible;
    }

    private void OnDataContextChanged(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (e.OldValue is MainViewModel previous)
            previous.TriggerCapturePanelVisible = false;
        if (e.NewValue is MainViewModel current)
            current.TriggerCapturePanelVisible = IsVisible;
    }

    private void OnCaptureSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (sender is ListBox { SelectedItem: TelemetryCapture capture } &&
            DataContext is MainViewModel viewModel && viewModel.SelectCaptureCommand.CanExecute(capture.Id))
            viewModel.SelectCaptureCommand.Execute(capture.Id);
    }
}

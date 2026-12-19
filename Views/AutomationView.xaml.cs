using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio.Views;

public partial class AutomationView : UserControl
{
    public static readonly DependencyProperty InputsValidProperty = DependencyProperty.Register(
        nameof(InputsValid), typeof(bool), typeof(AutomationView), new PropertyMetadata(true));
    public bool InputsValid => (bool)GetValue(InputsValidProperty);

    private void ToggleStepExpanded(object sender, RoutedEventArgs e)
    {
        if (sender is Button { DataContext: SequenceStep step })
            step.IsExpanded = !step.IsExpanded;
    }

    private void OnInputError(object sender, ValidationErrorEventArgs e)
    {
        if (e.Action == ValidationErrorEventAction.Added) SetValid(false);
        else Dispatcher.InvokeAsync(RefreshValidation);
    }

    private void RefreshValidation() => SetValid(!HasErrors(Editor) && !HasSequenceErrors());

    private bool HasSequenceErrors()
    {
        if (DataContext is not IMainViewModel viewModel) return false;
        return viewModel.Automation.Sequence.Groups.Any(group => !string.IsNullOrEmpty(group.Error)
            || group.Steps.Any(step => !string.IsNullOrEmpty(step.Error)));
    }

    private static bool HasErrors(DependencyObject root)
    {
        if (Validation.GetHasError(root)) return true;
        for (int i = 0; i < System.Windows.Media.VisualTreeHelper.GetChildrenCount(root); ++i)
            if (HasErrors(System.Windows.Media.VisualTreeHelper.GetChild(root, i))) return true;
        return false;
    }

    private void SetValid(bool valid)
    {
        SetValue(InputsValidProperty, valid);
        InputWarning.Visibility = valid ? Visibility.Collapsed : Visibility.Visible;
    }

    public AutomationView()
    {
        InitializeComponent();
        Editor.AddHandler(UnloadedEvent, new RoutedEventHandler((_, _) => Dispatcher.InvokeAsync(RefreshValidation)));
        Editor.AddHandler(Button.ClickEvent, new RoutedEventHandler((_, _) =>
        {
            if (!InputsValid) Dispatcher.InvokeAsync(RefreshValidation, System.Windows.Threading.DispatcherPriority.Loaded);
        }));
        IsVisibleChanged += (_, e) =>
        {
            if (e.NewValue is true)
            {
                HudAnimation.Entrance(this, this);
            }
        };
    }
}

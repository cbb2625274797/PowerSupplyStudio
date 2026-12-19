using System.Windows.Controls.Primitives;

namespace PowerSupplyStudio.Controls;

/// <summary>Only a device readback changes the visual state, not a local click.</summary>
public sealed class OutputToggle : ToggleButton
{
    protected override void OnToggle() { }
}

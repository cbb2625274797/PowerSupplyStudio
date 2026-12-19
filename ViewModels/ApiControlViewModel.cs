using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.ViewModels;

public sealed class ApiControlViewModel : ObservableObject
{
    private string _status = "本机 API 尚未启动";
    private string _endpoint = "未监听";
    private string _tokenCopyStatus = "API 运行后可复制本机令牌。";
    private string? _token;
    private string? _error;
    private readonly Action<string> _writeClipboard;

    public string Status { get => _status; private set => SetProperty(ref _status, value); }
    public string Endpoint { get => _endpoint; private set => SetProperty(ref _endpoint, value); }
    public string TokenCopyStatus { get => _tokenCopyStatus; private set => SetProperty(ref _tokenCopyStatus, value); }
    public string? Error { get => _error; private set => SetProperty(ref _error, value); }
    public System.Windows.Input.ICommand CopyTokenCommand { get; }

    public ApiControlViewModel()
        : this(token => System.Windows.Forms.Clipboard.SetText(token, System.Windows.Forms.TextDataFormat.UnicodeText))
    {
    }

    public ApiControlViewModel(Action<string> writeClipboard)
    {
        ArgumentNullException.ThrowIfNull(writeClipboard);
        _writeClipboard = writeClipboard;
        CopyTokenCommand = new RelayCommand(CopyToken, () => !string.IsNullOrEmpty(_token));
    }

    private void CopyToken()
    {
        if (string.IsNullOrEmpty(_token)) return;
        try
        {
            _writeClipboard(_token);
            TokenCopyStatus = "令牌已复制到剪贴板；仅粘贴到可信本机客户端。";
        }
        catch (Exception exception) when (exception is System.Runtime.InteropServices.ExternalException
                                           or System.Threading.ThreadStateException)
        {
            TokenCopyStatus = "剪贴板暂不可用，请重试。";
        }
    }

    public void SetStarted(string endpoint, string token)
    {
        Endpoint = endpoint;
        _token = token;
        Error = null;
        TokenCopyStatus = "令牌仅在此进程运行期间有效。";
        Status = "运行中 · 仅 127.0.0.1";
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
    }

    public void SetStopping()
    {
        _token = null;
        TokenCopyStatus = "API 正在停止，令牌不可复制。";
        Status = "正在停止";
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
    }

    public void SetStopped(string? error = null)
    {
        _token = null;
        Endpoint = "未监听";
        Error = error;
        TokenCopyStatus = "API 已停止，令牌已失效。";
        Status = error is null ? "已停止" : "启动/停止失败";
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
    }
}

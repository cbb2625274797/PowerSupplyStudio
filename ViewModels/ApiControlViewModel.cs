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
        CopyAgentPromptCommand = new RelayCommand(CopyAgentPrompt, () => !string.IsNullOrEmpty(_token));
    }

    public System.Windows.Input.ICommand CopyAgentPromptCommand { get; }

    private void CopyAgentPrompt()
    {
        if (string.IsNullOrEmpty(_token)) return;
        var folder = System.IO.Path.Combine(AppContext.BaseDirectory, "skills", "dp200-studio");
        if (!System.IO.File.Exists(System.IO.Path.Combine(folder, "SKILL.md")) ||
            !System.IO.File.Exists(System.IO.Path.Combine(folder, "scripts", "dp200.py")))
        {
            TokenCopyStatus = "未复制：随包 Skill 不完整，请恢复完整发布目录。请勿粘贴剪贴板原内容。";
            return;
        }

        using var contract = System.Text.Json.JsonDocument.Parse(Api.OpenApiDocument.Json);
        var version = contract.RootElement.GetProperty("info").GetProperty("version").GetString();
        var prompt = $"""
            请接入这台 Windows 电脑上的 Power Supply Studio（DP200，API {version}）。本次只检查状态，不扫描、连接或改变设备和应用设置。
            随包 Skill 目录："{folder}"。读取其中的 SKILL.md；若支持本地安装且未安装，请用你的用户级 Skill 机制安装此目录。不覆盖已有版本，不联网下载。不支持安装或有版本冲突时，直接使用随包文件。
            在该目录中运行：python -I -X utf8 scripts/dp200.py --base-url {Endpoint} inspect
            仅访问上述本机地址，禁用代理和重定向。仅用安全注入的 DP200_API_TOKEN 或由我在本机终端隐藏输入令牌；不要读取剪贴板、索取聊天中的令牌或将令牌写入命令、文件和日志。无法安全认证或访问本机时，请说明缺少的条件并停止。
            请报告 API 版本、数据来源、连接、遥测和输出状态，隐藏设备地址。后续写入仅限我明确指定的操作，遵循 Skill 的预检、--write 和回读规则，结果不明不重试。
            """;
        CopyText(prompt, "提示词已复制，不含令牌。请发给本机 Agent。");
    }

    private void CopyToken()
    {
        if (string.IsNullOrEmpty(_token)) return;
        CopyText(_token, "令牌已复制到剪贴板；仅粘贴到可信本机客户端。");
    }

    private void CopyText(string text, string success)
    {
        try
        {
            _writeClipboard(text);
            TokenCopyStatus = success;
        }
        catch (Exception exception) when (exception is System.Runtime.InteropServices.ExternalException
                                           or System.Threading.ThreadStateException)
        {
            TokenCopyStatus = "剪贴板暂不可用，勿粘贴原内容，请重试。";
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

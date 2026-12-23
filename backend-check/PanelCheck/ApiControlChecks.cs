using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Controls;
using System.Windows.Threading;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    static void CheckNoPublicStringPropertyContains(ApiControlViewModel vm, params string[] secrets)
    {
        var leaked = typeof(ApiControlViewModel)
            .GetProperties(BindingFlags.Instance | BindingFlags.Public)
            .Where(property => property.PropertyType == typeof(string) && property.GetMethod is { IsPublic: true })
            .Where(property =>
            {
                var value = (string?)property.GetValue(vm);
                return value is not null && secrets.Any(secret => value.Contains(secret, StringComparison.Ordinal));
            })
            .Select(property => property.Name)
            .ToArray();
        Check(leaked.Length == 0, "token leaked via public string properties: " + string.Join(", ", leaked));
    }

    static void CheckGenericCopySuccess(ApiControlViewModel vm, string token)
    {
        Check(vm.TokenCopyStatus.Contains("已复制", StringComparison.Ordinal)
              && !vm.TokenCopyStatus.Contains(token, StringComparison.Ordinal), "copy success status must be generic and non-sensitive");
        CheckNoPublicStringPropertyContains(vm, token);
    }

    static async Task TestApiControl()
    {
        const string firstToken = "  synthetic:token/+=%? Ω \t";
        const string nextToken = "synthetic-next-token with spaces";
        var clipboardWrites = new List<string>();
        var vm = new ApiControlViewModel(clipboardWrites.Add);

        Check(!vm.CopyTokenCommand.CanExecute(null), "copy must be unavailable before start");
        vm.CopyTokenCommand.Execute(null);
        Check(clipboardWrites.Count == 0, "direct execute must not copy before start");

        vm.SetStarted("http://127.0.0.1:18080", firstToken);
        Check(vm.CopyTokenCommand.CanExecute(null), "copy must be available after start");
        vm.CopyTokenCommand.Execute(null);
        Check(clipboardWrites.Count == 1 && clipboardWrites[0] == firstToken, "copy must preserve the exact token and write once");
        CheckGenericCopySuccess(vm, firstToken);

        var view = new SystemView { DataContext = new { ApiControl = vm } };
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        var copyButton = Find<Button>(view).Single(button => button.Content as string == "复制本机 API 令牌");
        Check(ReferenceEquals(copyButton.Command, vm.CopyTokenCommand), "SystemView copy button command binding");
        Check(copyButton.Content as string == "复制本机 API 令牌", "SystemView copy button content");

        int writesBeforeStopping = clipboardWrites.Count;
        vm.SetStopping();
        Check(!vm.CopyTokenCommand.CanExecute(null), "stopping must immediately disable copy");
        vm.CopyTokenCommand.Execute(null);
        Check(clipboardWrites.Count == writesBeforeStopping, "direct execute must not copy while stopping");
        CheckNoPublicStringPropertyContains(vm, firstToken);

        vm.SetStopped();
        Check(!vm.CopyTokenCommand.CanExecute(null), "stopped must disable copy");
        Check(vm.Endpoint == "未监听" && vm.Status == "已停止", "stopped state must clear endpoint");
        vm.CopyTokenCommand.Execute(null);
        Check(clipboardWrites.Count == writesBeforeStopping, "direct execute must not copy after stop");
        CheckNoPublicStringPropertyContains(vm, firstToken);

        vm.SetStarted("http://127.0.0.1:18081", nextToken);
        Check(vm.CopyTokenCommand.CanExecute(null), "copy must be enabled on the next start");
        vm.CopyTokenCommand.Execute(null);
        Check(clipboardWrites.SequenceEqual(new[] { firstToken, nextToken }), "next start must copy only the new token");
        CheckGenericCopySuccess(vm, nextToken);
        CheckNoPublicStringPropertyContains(vm, firstToken, nextToken);

        const string retryToken = "synthetic-retry-token:!?";
        var attempts = new List<string>();
        Exception? clipboardFailure = null;
        var retryVm = new ApiControlViewModel(token =>
        {
            attempts.Add(token);
            var failure = clipboardFailure;
            clipboardFailure = null;
            if (failure is not null) throw failure;
        });
        retryVm.SetStarted("http://127.0.0.1:18082", retryToken);

        var externalFailure = new ExternalException("synthetic external clipboard diagnostic");
        clipboardFailure = externalFailure;
        retryVm.CopyTokenCommand.Execute(null);
        Check(retryVm.TokenCopyStatus == "剪贴板暂不可用，勿粘贴原内容，请重试。"
              && !retryVm.TokenCopyStatus.Contains(externalFailure.Message, StringComparison.Ordinal)
              && !retryVm.TokenCopyStatus.Contains(retryToken, StringComparison.Ordinal), "ExternalException must produce generic retry text");
        CheckNoPublicStringPropertyContains(retryVm, retryToken);
        retryVm.CopyTokenCommand.Execute(null);
        Check(attempts.Count == 2 && attempts.All(token => token == retryToken), "copy must succeed after ExternalException retry");
        CheckGenericCopySuccess(retryVm, retryToken);

        var threadFailure = new ThreadStateException("synthetic thread state diagnostic");
        clipboardFailure = threadFailure;
        retryVm.CopyTokenCommand.Execute(null);
        Check(retryVm.TokenCopyStatus == "剪贴板暂不可用，勿粘贴原内容，请重试。"
              && !retryVm.TokenCopyStatus.Contains(threadFailure.Message, StringComparison.Ordinal)
              && !retryVm.TokenCopyStatus.Contains(retryToken, StringComparison.Ordinal), "ThreadStateException must produce generic retry text");
        CheckNoPublicStringPropertyContains(retryVm, retryToken);
        retryVm.CopyTokenCommand.Execute(null);
        Check(attempts.Count == 4 && attempts.All(token => token == retryToken), "copy must succeed after ThreadStateException retry");
        CheckGenericCopySuccess(retryVm, retryToken);

        var promptButton = Find<Button>(view).Single(button => button.Content as string == "复制 Agent 提示词");
        Check(ReferenceEquals(promptButton.Command, vm.CopyAgentPromptCommand), "SystemView prompt binding");
        var prompts = new List<string>();
        var agent = new ApiControlViewModel(prompts.Add);
        void CheckUnavailable()
        {
            int before = prompts.Count;
            Check(!agent.CopyAgentPromptCommand.CanExecute(null), "prompt disabled without an active API");
            agent.CopyAgentPromptCommand.Execute(null);
            Check(prompts.Count == before, "inactive API must not write a prompt");
        }
        CheckUnavailable();
        var folder = System.IO.Path.Combine(AppContext.BaseDirectory, "skills", "dp200-studio");
        foreach (var (port, secret) in new[] { (18080, firstToken), (18081, nextToken) })
        {
            var address = $"http://127.0.0.1:{port}";
            agent.SetStarted(address, secret);
            Check(agent.CopyAgentPromptCommand.CanExecute(null), "prompt enabled at startup");
            int previousCount = prompts.Count;
            agent.CopyAgentPromptCommand.Execute(null);
            Check(prompts.Count == previousCount + 1, "exactly one prompt per click");
            var prompt = prompts.Last();
            Check(prompt.Contains(folder) && prompt.Contains("SKILL.md") && prompt.Contains("API 1.4.0")
                  && prompt.Contains($"scripts/dp200.py --base-url {address} inspect")
                  && !prompt.Contains(firstToken) && !prompt.Contains(nextToken)
                  && !prompt.Contains("Bearer ") && agent.TokenCopyStatus.Contains("不含令牌"),
                  "prompt must point to the bundled skill and current port without credentials");
            agent.SetStopping();
            CheckUnavailable();
            agent.SetStopped();
            CheckUnavailable();
        }
        Check(!prompts.Last().Contains(":18080"), "prompt cannot reuse the previous port");
        clipboardFailure = externalFailure;
        retryVm.CopyAgentPromptCommand.Execute(null);
        Check(retryVm.TokenCopyStatus.Contains("勿粘贴") && !attempts.Last().Contains(retryToken),
              "clipboard failure must warn against pasting the previous token");
        retryVm.CopyAgentPromptCommand.Execute(null);
        Check(retryVm.TokenCopyStatus.Contains("提示词已复制"), "prompt copy retry");
        Console.WriteLine("PASS: offline agent prompt, bundle paths, dynamic address, lifecycle, clipboard failure and secrecy");
        Console.WriteLine("PASS: offline API token copy lifecycle, retry handling, public-property secrecy, and SystemView command binding");
    }
}

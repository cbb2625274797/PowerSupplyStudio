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
        Check(retryVm.TokenCopyStatus == "剪贴板暂不可用，请重试。"
              && !retryVm.TokenCopyStatus.Contains(externalFailure.Message, StringComparison.Ordinal)
              && !retryVm.TokenCopyStatus.Contains(retryToken, StringComparison.Ordinal), "ExternalException must produce generic retry text");
        CheckNoPublicStringPropertyContains(retryVm, retryToken);
        retryVm.CopyTokenCommand.Execute(null);
        Check(attempts.Count == 2 && attempts.All(token => token == retryToken), "copy must succeed after ExternalException retry");
        CheckGenericCopySuccess(retryVm, retryToken);

        var threadFailure = new ThreadStateException("synthetic thread state diagnostic");
        clipboardFailure = threadFailure;
        retryVm.CopyTokenCommand.Execute(null);
        Check(retryVm.TokenCopyStatus == "剪贴板暂不可用，请重试。"
              && !retryVm.TokenCopyStatus.Contains(threadFailure.Message, StringComparison.Ordinal)
              && !retryVm.TokenCopyStatus.Contains(retryToken, StringComparison.Ordinal), "ThreadStateException must produce generic retry text");
        CheckNoPublicStringPropertyContains(retryVm, retryToken);
        retryVm.CopyTokenCommand.Execute(null);
        Check(attempts.Count == 4 && attempts.All(token => token == retryToken), "copy must succeed after ThreadStateException retry");
        CheckGenericCopySuccess(retryVm, retryToken);

        Console.WriteLine("PASS: offline API token copy lifecycle, retry handling, public-property secrecy, and SystemView command binding");
    }
}

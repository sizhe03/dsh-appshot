param([Parameter(Mandatory = $true)][string]$WorkerPath)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, Accessibility

$worker = [IO.File]::ReadAllText($WorkerPath)
$source = [regex]::Match($worker, '(?ms)^\$csharp = @''\r?\n(.*?)\r?\n''@')
if (!$source.Success) { throw 'Could not find the C# source in uia-worker.ps1' }

$harness = @'
public static class AppshotIdTest {
    public static string Format(string[] nodes, string[] ids, bool compact) {
        var tree = new StringBuilder();
        var output = new DshUiaExtractor.AutomationIdOutput(tree);
        for (int i = 0; i < nodes.Length; i++) {
            if (i > 0) tree.Append('\n');
            tree.Append(nodes[i]);
            output.Append(ids[i]);
        }
        return (compact ? output.Compact() : tree).ToString();
    }
}
'@

$refs = @(
    [System.Windows.Automation.AutomationElement].Assembly.Location,
    [System.Windows.Automation.ControlType].Assembly.Location,
    [System.Windows.Rect].Assembly.Location,
    [Accessibility.IAccessible].Assembly.Location
) | Select-Object -Unique
Add-Type -ReferencedAssemblies $refs -TypeDefinition ($source.Groups[1].Value + "`n" + $harness)

$cases = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$results = @(
    foreach ($case in $cases) {
        [AppshotIdTest]::Format([string[]]$case.nodes, [string[]]$case.ids, [bool]$case.compact)
    }
)
[Console]::WriteLine((ConvertTo-Json -InputObject $results -Compress))

# UIA + MSAA Dual-Engine tree extractor v4:
#   - Engine 1 (UIA): Fast budgeted BFS via FindAll(TreeScope.Children) +
#     6-property CacheRequest + leaf skipping + per-node try/catch.
#   - Engine 2 (MSAA): Automatically activates when a window contains a
#     Chrome_RenderWidgetHostHWND whose UIA tree is empty/orphaned (e.g.
#     WorkBuddy / Electron) or when UIA yields <=2 nodes. Sends
#     WM_GETOBJECT(OBJID_CLIENT) to wake Chromium, then walks IAccessible via
#     AccessibleObjectFromWindow + AccessibleChildren extracting hierarchy,
#     accRole, accState, accName, and accValue within a hard time budget.

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, Accessibility

$ErrorActionPreference = 'Stop'

$utf8 = New-Object System.Text.UTF8Encoding $false
try {
  [Console]::OutputEncoding = $utf8
  [Console]::InputEncoding = $utf8
  $OutputEncoding = $utf8
} catch { }

$csharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Accessibility;

public static class DshUiaExtractor {
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeoutW(
        IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam,
        uint fuFlags, uint uTimeout, out UIntPtr lpdwResult
    );

    [DllImport("oleacc.dll")]
    private static extern int AccessibleObjectFromWindow(
        IntPtr hwnd, uint dwId, ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out object ppvObject
    );

    [DllImport("oleacc.dll")]
    private static extern int AccessibleChildren(
        // object, not IAccessible.
        //
        // Chromium hands back a VT_DISPATCH wrapper for its own subtree. It
        // does not always cast to IAccessible, but it is still a valid
        // dispatch target. Declaring this parameter as IAccessible makes the
        // marshaller throw as soon as that wrapper is passed back in on a
        // recursive call; the tree then collapses to a single line.
        [MarshalAs(UnmanagedType.Interface)] object paccContainer,
        int iChildStart, int cChildren,
        [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] object[] rgvarChildren,
        out int pcObtained
    );

    [DllImport("oleacc.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetRoleTextW(uint lRole, StringBuilder lpszRole, uint cchRoleMax);

    private const uint WM_GETOBJECT = 0x003D;
    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const uint OBJID_CLIENT_UINT = 0xFFFFFFFCu;
    private static readonly IntPtr OBJID_CLIENT_PTR = new IntPtr(-4);
    private static readonly Guid IID_IAccessible = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71");

    // MSAA state bitflags
    private const int STATE_UNAVAILABLE = 0x00000001;
    private const int STATE_SELECTED    = 0x00000002;
    private const int STATE_CHECKED     = 0x00000010;
    private const int STATE_READONLY    = 0x00000040;
    private const int STATE_EXPANDED    = 0x00000200;
    private const int STATE_COLLAPSED   = 0x00000400;
    private const int STATE_INVISIBLE   = 0x00008000;
    private const int STATE_OFFSCREEN   = 0x00010000;
    private const int STATE_PROTECTED   = 0x20000000;

    // UIA ControlType IDs
    private static readonly int PaneId = ControlType.Pane.Id;
    private static readonly int GroupId = ControlType.Group.Id;
    private static readonly int CustomId = ControlType.Custom.Id;

    private static readonly int EditId = ControlType.Edit.Id;
    // Ranges: the only place a slider or progress bar exposes its position.
    private static readonly int SliderId = ControlType.Slider.Id;
    private static readonly int ButtonId = ControlType.Button.Id;
    private static readonly int ImageId = ControlType.Image.Id;
    private static readonly int TextId = ControlType.Text.Id;
    private static readonly int SeparatorId = ControlType.Separator.Id;
    private static readonly int HyperlinkId = ControlType.Hyperlink.Id;
    private static readonly int CheckBoxId = ControlType.CheckBox.Id;
    private static readonly int RadioButtonId = ControlType.RadioButton.Id;
    private static readonly int TabId = ControlType.Tab.Id;
    private static readonly int ProgressBarId = ControlType.ProgressBar.Id;
    private static readonly int DocumentId = ControlType.Document.Id;
    private static readonly int ComboBoxId = ControlType.ComboBox.Id;
    private static readonly int SpinnerId = ControlType.Spinner.Id;

    private static readonly int MenuItemId = ControlType.MenuItem.Id;
    private static readonly int TreeItemId = ControlType.TreeItem.Id;

    private static readonly int ListItemId = ControlType.ListItem.Id;
    private static readonly int TabItemId = ControlType.TabItem.Id;
    private static readonly int DataItemId = ControlType.DataItem.Id;

    private static readonly HashSet<int> LeafTypes = new HashSet<int> {
        ControlType.Text.Id,
        ControlType.Image.Id,
        ControlType.Edit.Id,
        ControlType.CheckBox.Id,
        ControlType.RadioButton.Id,
        ControlType.Separator.Id,
        ControlType.ScrollBar.Id,
        ControlType.Thumb.Id,
        ControlType.ProgressBar.Id,
        ControlType.Slider.Id
    };

    private struct QueueNode {
        public AutomationElement El;
        public int Depth;
    }

    private struct PassResult {
        public string Text;
        public int Emitted;
        public int Visited;
        public bool Truncated;
        public string Engine;
    }

    private static List<IntPtr> FindRenderChildWindows(IntPtr parentHwnd) {
        var found = new List<IntPtr>(4);
        var cls = new StringBuilder(128);
        EnumWindowsProc cb = (child, lp) => {
            cls.Length = 0;
            int n = GetClassNameW(child, cls, cls.Capacity);
            if (n > 0) {
                string name = cls.ToString();
                if (name == "Chrome_RenderWidgetHostHWND" || name.IndexOf("RenderWidgetHost", StringComparison.OrdinalIgnoreCase) >= 0) {
                    found.Add(child);
                }
            }
            return true;
        };
        try {
            EnumChildWindows(parentHwnd, cb, IntPtr.Zero);
        } catch { }
        GC.KeepAlive(cb);
        return found;
    }

    private static void WakeChromiumAccessibility(IntPtr hwnd) {
        try {
            UIntPtr result;
            SendMessageTimeoutW(hwnd, WM_GETOBJECT, UIntPtr.Zero, OBJID_CLIENT_PTR, SMTO_ABORTIFHUNG, 150, out result);
        } catch { }
    }

    private static object TryGetCached(AutomationElement el, AutomationProperty prop) {
        try {
            object val = el.GetCachedPropertyValue(prop, true);
            return val == AutomationElement.NotSupported ? null : val;
        } catch {
            return null;
        }
    }

    private static string CleanSingleLine(string value, int maxLen) {
        if (string.IsNullOrWhiteSpace(value)) return string.Empty;
        var sb = new StringBuilder(Math.Min(value.Length, maxLen + 8));
        bool prevSpace = false;
        for (int i = 0; i < value.Length; i++) {
            char c = value[i];
            if (c == '\r' || c == '\n' || c == '\t') {
                if (!prevSpace && sb.Length > 0) {
                    sb.Append(' ');
                    prevSpace = true;
                }
            } else {
                sb.Append(c);
                prevSpace = false;
            }
            if (sb.Length >= maxLen) break;
        }
        return sb.ToString().Trim();
    }

    private static void AppendJsonString(StringBuilder sb, string value) {
        sb.Append('"');
        if (!string.IsNullOrEmpty(value)) {
            for (int i = 0; i < value.Length; i++) {
                char c = value[i];
                switch (c) {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4"));
                        } else {
                            sb.Append(c);
                        }
                        break;
                }
            }
        }
        sb.Append('"');
    }

    internal sealed class AutomationIdOutput {
        private const int InlineLimit = 80;
        private const string Truncated = "... [truncated]";
        private const string TableHeader = "\n\nAutomationId table (ID-ref -> full ID):";

        private struct Occurrence {
            internal int Start;
            internal int Length;
            internal string RawId;
        }

        private readonly StringBuilder tree;
        private readonly List<Occurrence> longIds = new List<Occurrence>();

        internal AutomationIdOutput(StringBuilder tree) {
            this.tree = tree;
        }

        internal void Append(string rawId) {
            string display = CleanSingleLine(rawId, 4096);
            if (display.Length == 0) return;
            int start = tree.Length;
            tree.Append(" ID: ");
            if (display.Length <= InlineLimit) {
                tree.Append(display);
                return;
            }
            tree.Append(display, 0, InlineLimit);
            tree.Append(Truncated);
            longIds.Add(new Occurrence { Start = start, Length = tree.Length - start, RawId = rawId });
        }

        internal StringBuilder Compact() {
            if (longIds.Count < 2) return tree;

            var counts = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (Occurrence occurrence in longIds) {
                int count;
                counts.TryGetValue(occurrence.RawId, out count);
                counts[occurrence.RawId] = count + 1;
            }

            var references = new Dictionary<string, string>(StringComparer.Ordinal);
            var table = new StringBuilder(TableHeader);
            int savings = 0;
            foreach (Occurrence occurrence in longIds) {
                int count;
                if (!counts.TryGetValue(occurrence.RawId, out count) || count < 2) continue;
                counts.Remove(occurrence.RawId);

                string number = (references.Count + 1).ToString(System.Globalization.CultureInfo.InvariantCulture);
                string reference = " ID-ref: " + number;
                int removed = (occurrence.Length - reference.Length) * count;
                // The full raw value cannot save space if it is already
                // larger than the inline fields it would replace.
                if (removed <= occurrence.RawId.Length) continue;

                int before = table.Length;
                table.Append('\n').Append(number).Append(" = ");
                AppendJsonString(table, occurrence.RawId);
                int saved = removed - (table.Length - before);
                if (saved <= 0) {
                    table.Length = before;
                    continue;
                }
                references.Add(occurrence.RawId, reference);
                savings += saved;
            }
            if (savings <= TableHeader.Length) return tree;

            string original = tree.ToString();
            var compact = new StringBuilder(original.Length - savings + TableHeader.Length);
            int cursor = 0;
            foreach (Occurrence occurrence in longIds) {
                string reference;
                if (!references.TryGetValue(occurrence.RawId, out reference)) continue;
                compact.Append(original, cursor, occurrence.Start - cursor);
                compact.Append(reference);
                cursor = occurrence.Start + occurrence.Length;
            }
            compact.Append(original, cursor, original.Length - cursor);
            compact.Append(table);
            return compact;
        }
    }

    // ------------------------------------------------------------------
    // Engine 1: Budgeted UIA BFS
    // ------------------------------------------------------------------
    private static PassResult RunUiaPass(
        AutomationElement root,
        Stopwatch sw,
        int maxNodes,
        int maxDepth,
        int totalBudgetMs,
        int patternBudgetMs
    ) {
        var cond = Condition.TrueCondition;
        var cache = new CacheRequest();
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.LocalizedControlTypeProperty);
        cache.Add(AutomationElement.ControlTypeProperty);
        cache.Add(AutomationElement.IsEnabledProperty);
        cache.Add(AutomationElement.IsOffscreenProperty);
        cache.Add(AutomationElement.IsPasswordProperty);
        // AutomationId comes from the same single FindAll, so registering it
        // costs nothing measurable. Chromium fills it with the element's DOM id
        // ("nav-pro-link", "package-tab-readme"), which is what a caller needs
        // when it wants to act on a specific control rather than guess by label.
        cache.Add(AutomationElement.AutomationIdProperty);
        cache.TreeFilter = cond;

        var queue = new Queue<QueueNode>(256);
        queue.Enqueue(new QueueNode { El = root, Depth = 0 });

        var textSb = new StringBuilder(16384);
        var automationIds = new AutomationIdOutput(textSb);
        var states = new List<string>(6);
        int visited = 0;
        int emitted = 0;
        bool truncated = false;
        long totalDeadline = sw.ElapsedMilliseconds + totalBudgetMs;
        long patternDeadline = sw.ElapsedMilliseconds + patternBudgetMs;
        // Filled by TextPattern on the Document node, appended once at the end.
        string documentText = string.Empty;

        while (queue.Count > 0) {
            if (visited >= maxNodes || sw.ElapsedMilliseconds >= totalDeadline) {
                truncated = true;
                break;
            }

            QueueNode current = queue.Dequeue();
            if (current.Depth >= maxDepth) continue;

            AutomationElementCollection children = null;
            try {
                using (cache.Activate()) {
                    children = current.El.FindAll(TreeScope.Children, cond);
                }
            } catch {
                continue;
            }
            if (children == null) continue;

            int count = 0;
            try { count = children.Count; } catch { continue; }

            int childDepth = current.Depth + 1;
            int indentSpaces = Math.Min(current.Depth, 8) * 2;

            for (int i = 0; i < count; i++) {
                if (visited >= maxNodes || sw.ElapsedMilliseconds >= totalDeadline) {
                    truncated = true;
                    break;
                }

                AutomationElement el = null;
                try { el = children[i]; } catch { continue; }
                if (el == null) continue;

                visited++;

                string name = CleanSingleLine(TryGetCached(el, AutomationElement.NameProperty) as string, 600);
                ControlType ct = TryGetCached(el, AutomationElement.ControlTypeProperty) as ControlType;
                int ctId = ct != null ? ct.Id : -1;

                // A node with neither a name nor a value tells the reader
                // nothing: Chromium emits dozens of empty Alerts and unlabeled
                // images per page. Interactive roles keep their line even
                // without a name, because their presence is a fact about the
                // page, and they are always expanded.
                bool interactiveRole = ctId == ButtonId || ctId == EditId                     || ctId == TabItemId || ctId == MenuItemId || ctId == ListItemId
                    || ctId == ComboBoxId || ctId == CheckBoxId || ctId == RadioButtonId
                    || ctId == SliderId || ctId == TreeItemId || ctId == HyperlinkId
                    || ctId == DataItemId || ctId == TabId || ctId == DocumentId;

                // Always expand containers, including offscreen ones.
                //
                // A previous rule skipped offscreen containers to save budget.
                // That was wrong for the web: Chromium marks the Document's
                // wrapper groups offscreen when the page is scrolled, and the
                // rule then cut the entire page body. Measured on an npm page:
                // Document held 393 descendants, the tree reported 86 nodes and
                // none of the page, while Document text carried the prose.
                //
                // LeafTypes still stops the genuinely terminal controls, which
                // is where the budget pressure actually came from.
                bool descend = childDepth < maxDepth && !LeafTypes.Contains(ctId);
                if (descend) {
                    queue.Enqueue(new QueueNode { El = el, Depth = childDepth });
                }

                string kind = TryGetCached(el, AutomationElement.LocalizedControlTypeProperty) as string;
                if (string.IsNullOrWhiteSpace(kind)) {
                    if (ct != null && !string.IsNullOrEmpty(ct.ProgrammaticName)) {
                        kind = ct.ProgrammaticName.StartsWith("ControlType.")
                            ? ct.ProgrammaticName.Substring("ControlType.".Length)
                            : ct.ProgrammaticName;
                    } else {
                        kind = "Element";
                    }
                }

                // An unnamed node contributes nothing except the fact that it
                // exists. Chromium emits hundreds of those: measured on a
                // YouTube watch page, 190 empty Groups, 52 offscreen Groups and
                // 33 empty Text nodes, against 236 named lines. Keeping group
                // boundaries "for structure" cost 54% of the transcript for no
                // information, so the only unnamed node worth a line is the
                // Document itself, which marks where page content begins.
                if (name.Length == 0 && ctId != DocumentId) {
                    continue;
                }

                states.Clear();

                object enabledObj = TryGetCached(el, AutomationElement.IsEnabledProperty);
                if (enabledObj is bool && !(bool)enabledObj) states.Add("disabled");

                object offscreenObj = TryGetCached(el, AutomationElement.IsOffscreenProperty);
                if (offscreenObj is bool && (bool)offscreenObj) states.Add("offscreen");

                object passwordObj = TryGetCached(el, AutomationElement.IsPasswordProperty);
                if (passwordObj is bool && (bool)passwordObj) states.Add("password");

                string value = string.Empty;
                if (sw.ElapsedMilliseconds < patternDeadline) {
                    if (ctId == EditId || ctId == DocumentId || ctId == ComboBoxId || ctId == SpinnerId) {
                        try {
                            object vpObj;
                            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vpObj)) {
                                var vp = vpObj as ValuePattern;
                                if (vp != null) {
                                    if (!vp.Current.IsReadOnly) states.Add("settable, string");
                                    // The address bar and any text field carry their
                                    // content here, not in Name.
                                    try {
                                        string v = vp.Current.Value;
                                        if (!string.IsNullOrEmpty(v) && !string.Equals(v, name, StringComparison.Ordinal)) {
                                            value = v.Length > 600 ? v.Substring(0, 600) : v;
                                        }
                                    } catch { }
                                }
                            }
                        } catch { }
                    }
                    // Sliders and progress bars expose their position only through
                    // RangeValuePattern. A page has a handful at most, so probing
                    // them costs nothing measurable while giving the transcript the
                    // player position and volume.
                    if (ctId == SliderId || ctId == ProgressBarId) {
                        try {
                            object rvObj;
                            if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out rvObj)) {
                                var rv = rvObj as RangeValuePattern;
                                if (rv != null) {
                                    states.Add("settable, float");
                                    try {
                                        double d = rv.Current.Value;
                                        value = d.ToString(System.Globalization.CultureInfo.InvariantCulture);
                                    } catch { }
                                }
                            }
                            // Some providers expose the position only through the
                            // value pattern; Chromium's media sliders are one.
                            if (value.Length == 0) {
                                object vp2Obj;
                                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp2Obj)) {
                                    var vp2 = vp2Obj as ValuePattern;
                                    if (vp2 != null) {
                                        try {
                                            string vs = vp2.Current.Value;
                                            if (!string.IsNullOrEmpty(vs)) value = vs;
                                        } catch { }
                                    }
                                }
                            }
                        } catch { }
                    }
                    // One TextPattern call on the Document gives the browser's own
                    // reading-order text: title, description, comments and the
                    // recommendation list, all contiguous. Reading it per node
                    // would be thousands of calls; the document node appears once.
                    if (ctId == DocumentId && documentText.Length == 0) {
                        try {
                            object tpObj;
                            if (el.TryGetCurrentPattern(TextPattern.Pattern, out tpObj)) {
                                var tp = tpObj as TextPattern;
                                if (tp != null) {
                                    string dt = tp.DocumentRange.GetText(16000);
                                    if (!string.IsNullOrEmpty(dt)) {
                                        // Chromium represents inline images with U+FFFC.
                                        // Kept, they produce long runs of invisible
                                        // filler that make the text hard to read.
                                        var clean = new StringBuilder(dt.Length);
                                        bool lastBlank = false;
                                        foreach (char ch in dt) {
                                            if (ch == '\uFFFC') continue;
                                            if (ch == '\n' || ch == '\r') {
                                                if (!lastBlank) { clean.Append('\n'); lastBlank = true; }
                                                continue;
                                            }
                                            if (ch == ' ' || ch == '\t') {
                                                if (!lastBlank) { clean.Append(' '); }
                                                continue;
                                            }
                                            clean.Append(ch);
                                            lastBlank = false;
                                        }
                                        documentText = clean.ToString().Trim();
                                    }
                                }
                            }
                        } catch { }
                    }
                    if (ctId == ComboBoxId || ctId == TreeItemId || ctId == MenuItemId) {
                        try {
                            object epObj;
                            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out epObj)) {
                                var ep = epObj as ExpandCollapsePattern;
                                if (ep != null) {
                                    var es = ep.Current.ExpandCollapseState;
                                    if (es == ExpandCollapseState.Collapsed) states.Add("collapsed");
                                    else if (es == ExpandCollapseState.Expanded) states.Add("expanded");
                                }
                            }
                        } catch { }
                    }
                    if (ctId == TabItemId || ctId == RadioButtonId || ctId == ListItemId || ctId == TreeItemId || ctId == DataItemId) {
                        try {
                            object spObj;
                            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out spObj)) {
                                var sp = spObj as SelectionItemPattern;
                                if (sp != null && sp.Current.IsSelected) states.Add("selected");
                            }
                        } catch { }
                    }
                }

                // Once the Document's TextPattern gave us the reading-order
                // text, repeating the same strings as individual Text nodes
                // only inflates the transcript. This check has to happen before
                // anything is appended: writing first and testing afterwards
                // leaves the line in the buffer.
                bool staticTextInsideDocument = documentText.Length > 0
                    && current.Depth > 0
                    && ctId == TextId
                    && !interactiveRole;
                if (staticTextInsideDocument) continue;

                if (emitted > 0) textSb.Append('\n');
                if (indentSpaces > 0) textSb.Append(' ', indentSpaces);
                textSb.Append(kind);
                if (states.Count > 0) {
                    textSb.Append(" (");
                    for (int s = 0; s < states.Count; s++) {
                        if (s > 0) textSb.Append(", ");
                        textSb.Append(states[s]);
                    }
                    textSb.Append(')');
                }
                if (name.Length > 0) {
                    textSb.Append(' ');
                    textSb.Append(name);
                }
                if (value.Length > 0) {
                    textSb.Append(" Value: ");
                    textSb.Append(value);
                }
                automationIds.Append(TryGetCached(el, AutomationElement.AutomationIdProperty) as string);
                emitted++;
            }
        }

        textSb = automationIds.Compact();

        // Append the browser's own reading-order text once. MSAA callers skip
        // this because the field stays empty there.
        if (documentText.Length > 0) {
            textSb.Append("\n\nDocument text:\n");
            textSb.Append(documentText);
        }

        return new PassResult {
            Text = textSb.ToString(),
            Emitted = emitted,
            Visited = visited,
            Truncated = truncated,
            Engine = "uia"
        };
    }

    // ------------------------------------------------------------------
    // Engine 2: Budgeted MSAA (IAccessible) Extractor for Chromium/Electron
    // ------------------------------------------------------------------
    private static string MsaaRoleName(object roleObj, out int roleInt) {
        roleInt = -1;
        if (roleObj == null) return "Element";
        if (roleObj is string) {
            string s = ((string)roleObj).Trim();
            return s.Length > 0 ? s : "Element";
        }
        try {
            roleInt = Convert.ToInt32(roleObj);
        } catch {
            return "Element";
        }
        switch (roleInt) {
            case 0x09: return "Window";
            case 0x0A: return "Client";
            case 0x0B: return "Menu";
            case 0x0C: return "MenuItem";
            case 0x0F: return "Document";
            case 0x10: return "Pane";
            case 0x12: return "Dialog";
            case 0x14: return "Group";
            case 0x15: return "Separator";
            case 0x16: return "ToolBar";
            case 0x17: return "StatusBar";
            case 0x18: return "Table";
            case 0x19: return "ColumnHeader";
            case 0x1A: return "RowHeader";
            case 0x1C: return "Row";
            case 0x1D: return "Cell";
            case 0x1E: return "Link";
            case 0x21: return "List";
            case 0x22: return "ListItem";
            case 0x23: return "Tree";
            case 0x24: return "TreeItem";
            case 0x25: return "TabItem";
            case 0x28: return "Image";
            case 0x29: return "Text";
            case 0x2A: return "Edit";
            case 0x2B: return "Button";
            case 0x2C: return "CheckBox";
            case 0x2D: return "RadioButton";
            case 0x2E: return "ComboBox";
            case 0x3C: return "Tab";
            default:
                try {
                    var sb = new StringBuilder(64);
                    if (GetRoleTextW((uint)roleInt, sb, (uint)sb.Capacity) > 0) {
                        return sb.ToString();
                    }
                } catch { }
                return "Element";
        }
    }

    private static bool IsMsaaStructuralRole(int roleInt) {
        return roleInt == 0x09 || roleInt == 0x0A || roleInt == 0x10 || roleInt == 0x14 || roleInt == -1;
    }

    private static void AppendMsaaLine(
        StringBuilder textSb,
        List<string> states,
        ref int emitted,
        int depth,
        string roleName,
        int roleInt,
        int stateFlags,
        string name,
        string value
    ) {
        bool hasName = name.Length > 0;
        bool hasVal = value.Length > 0 && !string.Equals(value, name, StringComparison.Ordinal);

        if (!hasName && !hasVal && IsMsaaStructuralRole(roleInt)) return;

        states.Clear();
        if ((stateFlags & STATE_UNAVAILABLE) != 0) states.Add("disabled");
        if ((stateFlags & STATE_OFFSCREEN) != 0) states.Add("offscreen");
        if ((stateFlags & STATE_PROTECTED) != 0) states.Add("password");
        if ((stateFlags & STATE_SELECTED) != 0) states.Add("selected");
        if ((stateFlags & STATE_CHECKED) != 0) states.Add("checked");
        if ((stateFlags & STATE_COLLAPSED) != 0) states.Add("collapsed");
        else if ((stateFlags & STATE_EXPANDED) != 0) states.Add("expanded");
        if (roleInt == 0x2A && (stateFlags & STATE_READONLY) == 0 && (stateFlags & STATE_UNAVAILABLE) == 0) {
            states.Add("settable, string");
        }

        if (emitted > 0) textSb.Append('\n');
        int indentSpaces = Math.Min(depth, 8) * 2;
        if (indentSpaces > 0) textSb.Append(' ', indentSpaces);
        textSb.Append(roleName);
        if (states.Count > 0) {
            textSb.Append(" (");
            for (int s = 0; s < states.Count; s++) {
                if (s > 0) textSb.Append(", ");
                textSb.Append(states[s]);
            }
            textSb.Append(')');
        }
        if (hasName) {
            textSb.Append(' ');
            textSb.Append(name);
        }
        if (hasVal) {
            textSb.Append(" [");
            textSb.Append(value);
            textSb.Append(']');
        }
        emitted++;
    }


    // ---- MSAA property access that survives Chromium's VT_DISPATCH ----
    //
    // A Chromium subtree node can arrive as a bare dispatch wrapper: it does
    // not implement IAccessible as far as a cast is concerned, yet every
    // acc* property is still readable through IDispatch. Trying the interface
    // first and falling back to reflection keeps both shapes working without
    // losing the recursion at the first dispatch-only child.

    private static object MsaaObjProp(object target, string prop, int childId) {
        if (target == null) return null;
        IAccessible ia = target as IAccessible;
        if (ia != null) {
            try {
                if (prop == "accRole") return ia.get_accRole(childId);
                if (prop == "accState") return ia.get_accState(childId);
            } catch { }
        }
        try {
            return target.GetType().InvokeMember(
                prop,
                System.Reflection.BindingFlags.GetProperty,
                null, target, new object[] { childId });
        } catch { return null; }
    }

    private static string MsaaStrProp(object target, string prop, int childId) {
        if (target == null) return string.Empty;
        IAccessible ia = target as IAccessible;
        if (ia != null) {
            try {
                if (prop == "accName") return ia.get_accName(childId) ?? string.Empty;
                if (prop == "accValue") return ia.get_accValue(childId) ?? string.Empty;
            } catch { }
        }
        try {
            object v = target.GetType().InvokeMember(
                prop,
                System.Reflection.BindingFlags.GetProperty,
                null, target, new object[] { childId });
            return v == null ? string.Empty : v.ToString();
        } catch { return string.Empty; }
    }

    private static int MsaaIntProp(object target, string prop, int childId, int fallback) {
        if (target == null) return fallback;
        IAccessible ia = target as IAccessible;
        if (ia != null) {
            try { if (prop == "accChildCount") return ia.accChildCount; } catch { }
        }
        object v = MsaaObjProp(target, prop, childId);
        if (v == null) {
            try {
                v = target.GetType().InvokeMember(
                    prop,
                    System.Reflection.BindingFlags.GetProperty,
                    null, target, new object[] { childId });
            } catch { return fallback; }
        }
        if (v == null) return fallback;
        try { return Convert.ToInt32(v); } catch { return fallback; }
    }

    private static void WalkMsaa(
        object accObject,
        int depth,
        int maxDepth,
        int maxNodes,
        Stopwatch sw,
        long deadlineMs,
        StringBuilder textSb,
        List<string> states,
        ref int visited,
        ref int emitted,
        ref bool truncated
    ) {
        if (accObject == null || depth > maxDepth) return;
        if (visited >= maxNodes || sw.ElapsedMilliseconds >= deadlineMs) {
            truncated = true;
            return;
        }
        visited++;

        int stateFlags = MsaaIntProp(accObject, "accState", 0, 0);

        // Skip hidden DOM subtrees (display:none / aria-hidden) while keeping offscreen scrolled items.
        if (depth > 0 && (stateFlags & STATE_INVISIBLE) != 0) return;

        int roleInt;
        string roleName = "Element";
        try { roleName = MsaaRoleName(MsaaObjProp(accObject, "accRole", 0), out roleInt); }
        catch { roleInt = -1; }

        string name = string.Empty;
        try { name = CleanSingleLine(MsaaStrProp(accObject, "accName", 0), 600); } catch { }

        string val = string.Empty;
        if (roleInt == 0x2A || roleInt == 0x1E || roleInt == 0x2E || roleInt == 0x0F) {
            try { val = CleanSingleLine(MsaaStrProp(accObject, "accValue", 0), 300); } catch { }
        }

        AppendMsaaLine(textSb, states, ref emitted, depth, roleName, roleInt, stateFlags, name, val);

        // Do not descend into pure leaf roles.
        if (depth >= maxDepth || roleInt == 0x29 || roleInt == 0x28 || roleInt == 0x15) return;

        int childCount = 0;
        try { childCount = MsaaIntProp(accObject, "accChildCount", 0, 0); } catch { return; }
        if (childCount <= 0) return;

        int fetchCount = Math.Min(childCount, 400);
        object[] children = new object[fetchCount];
        int obtained = 0;
        try {
            int hr = AccessibleChildren(accObject, 0, fetchCount, children, out obtained);
            if (hr < 0 || obtained <= 0) return;
        } catch {
            return;
        }

        for (int i = 0; i < obtained; i++) {
            if (visited >= maxNodes || sw.ElapsedMilliseconds >= deadlineMs) {
                truncated = true;
                return;
            }
            object child = children[i];
            if (child == null) continue;

            IAccessible childAcc = child as IAccessible;
            if (childAcc != null || !(child is int)) {
                WalkMsaa(child, depth + 1, maxDepth, maxNodes, sw, deadlineMs, textSb, states, ref visited, ref emitted, ref truncated);
            } else if (child is int) {
                int cid = (int)child;
                if (cid <= 0) continue;
                visited++;

                int cState = 0;
                try {
                    object cs = MsaaObjProp(accObject, "accState", cid);
                    if (cs != null) cState = Convert.ToInt32(cs);
                } catch { }
                if ((cState & STATE_INVISIBLE) != 0) continue;

                int cRoleInt;
                string cRole = "Element";
                try { cRole = MsaaRoleName(MsaaObjProp(accObject, "accRole", cid), out cRoleInt); }
                catch { cRoleInt = -1; }

                string cName = string.Empty;
                try { cName = CleanSingleLine(MsaaStrProp(accObject, "accName", cid), 600); } catch { }

                string cVal = string.Empty;
                if (cRoleInt == 0x2A || cRoleInt == 0x1E || cRoleInt == 0x2E) {
                    try { cVal = CleanSingleLine(MsaaStrProp(accObject, "accValue", cid), 300); } catch { }
                }

                AppendMsaaLine(textSb, states, ref emitted, depth + 1, cRole, cRoleInt, cState, cName, cVal);
            }
        }
    }

    private static PassResult RunMsaaPass(List<IntPtr> targets, Stopwatch sw, int maxNodes, int totalBudgetMs) {
        var textSb = new StringBuilder(16384);
        var states = new List<string>(6);
        int visited = 0;
        int emitted = 0;
        bool truncated = false;
        long deadline = sw.ElapsedMilliseconds + totalBudgetMs;

        for (int t = 0; t < targets.Count; t++) {
            if (visited >= maxNodes || sw.ElapsedMilliseconds >= deadline) {
                truncated = true;
                break;
            }
            IntPtr h = targets[t];
            WakeChromiumAccessibility(h);
            Guid iid = IID_IAccessible;
            object obj = null;
            try {
                int hr = AccessibleObjectFromWindow(h, OBJID_CLIENT_UINT, ref iid, out obj);
                if (hr != 0 || obj == null) continue;
            } catch {
                continue;
            }
            // Keep the raw object: a dispatch-only root is still walkable.
            if (obj == null) continue;
            WalkMsaa(obj, 0, 24, maxNodes, sw, deadline, textSb, states, ref visited, ref emitted, ref truncated);
        }

        return new PassResult {
            Text = textSb.ToString(),
            Emitted = emitted,
            Visited = visited,
            Truncated = truncated,
            Engine = "msaa"
        };
    }

    public static string ExtractJson(long hwndLong, int maxNodes, int totalBudgetMs, int patternBudgetMs) {
        var sw = Stopwatch.StartNew();
        IntPtr hwnd = new IntPtr(hwndLong);

        List<IntPtr> renderChildren = FindRenderChildWindows(hwnd);

        // Step 1: Fast budgeted UIA pass.
        PassResult best = new PassResult { Text = string.Empty, Emitted = 0, Visited = 0, Truncated = false, Engine = "uia" };
        AutomationElement root = null;
        try {
            root = AutomationElement.FromHandle(hwnd);
        } catch { }

        if (root != null) {
            // Wake the accessibility provider before the UIA walk.
            //
            // A Chromium window that has not been asked for its tree keeps the
            // provider dormant. A freshly restarted DSH reported 17 nodes of
            // window shell on the first capture and 316 on every capture after
            // something had already probed it. This is one SendMessage with a
            // short timeout and is a no-op once the provider is up.
            //
            // The UIA pass also gets the whole budget: capping it was meant to
            // fall through to MSAA quickly, but UIA reads Chromium pages well
            // (463 nodes measured on npm) and the cap only truncated good work.
            if (renderChildren.Count > 0) {
                foreach (IntPtr target in renderChildren) {
                    try { WakeChromiumAccessibility(target); } catch { }
                }
            } else {
                try { WakeChromiumAccessibility(hwnd); } catch { }
            }
            best = RunUiaPass(root, sw, maxNodes, 32, totalBudgetMs, patternBudgetMs);
        }


        // Step 2: MSAA dual-engine fallback for Chromium/Electron windows with empty/orphaned UIA
        // (e.g. WorkBuddy) or any window where UIA yielded <= 2 nodes.
        // A Chromium window that exposes a render widget always deserves the MSAA
        // pass. Measured on WorkBuddy: UIA reported 26 nodes of window chrome
        // and menu items, while MSAA reached 164 nodes including the whole
        // conversation. Node count alone cannot tell those apart, so the
        // presence of the render widget is the signal that decides.
        bool shouldTryMsaa = renderChildren.Count > 0 || (best.Emitted <= 2 && !best.Truncated);
        if (shouldTryMsaa) {
            var targets = renderChildren.Count > 0 ? renderChildren : new List<IntPtr> { hwnd };
            PassResult msaa = RunMsaaPass(targets, sw, maxNodes, totalBudgetMs);
            if (msaa.Emitted <= 2 && !msaa.Truncated && sw.ElapsedMilliseconds < 150) {
                Thread.Sleep(70);
                PassResult msaaRetry = RunMsaaPass(targets, sw, maxNodes, totalBudgetMs);
                if (msaaRetry.Emitted > msaa.Emitted) msaa = msaaRetry;
            }
            // Both engines have to be judged on what they produced, not on raw
            // node counts: on an npm page UIA emitted 85 clean nodes (with
            // Value and Document text) in 192 ms, while MSAA emitted 258 nodes
            // of unfiltered Chromium internals.
            //
            // The useful signal is whether UIA reached the page content at all.
            // A Chromium window that only shows its own shell (title bar and
            // menu items, no Document) means the page tree is closed to UIA,
            // and that is exactly the WorkBuddy case MSAA exists for.
            // Whether UIA can read this page at all is answered by one field.
            //
            // Measured: an npm page completed in 192 ms with Truncated=false
            // and 85 clean nodes; a WorkBuddy window spent its whole 1440 ms
            // budget in the same walk and came back Truncated=true with 26
            // nodes of window shell. A page whose tree is open to UIA finishes;
            // a page whose tree is closed to it burns the budget.
            //
            // This is more reliable than a node count (26 clears any small
            // threshold while containing nothing) and language-independent
            // (no comparison against localized control-type names).
            bool uiaSawPage = !best.Truncated;
            if (!uiaSawPage && msaa.Emitted > best.Emitted) {
                best = msaa;
            }
        }

        // Step 3: Lazy-activation UIA retry for Qt (Telegram) when neither engine saw content yet.
        if (best.Emitted <= 2 && !best.Truncated && renderChildren.Count == 0 && sw.ElapsedMilliseconds < 150) {
            Thread.Sleep(70);
            try {
                root = AutomationElement.FromHandle(hwnd);
                if (root != null) {
                    PassResult retry = RunUiaPass(root, sw, maxNodes, 24, totalBudgetMs, patternBudgetMs);
                    if (retry.Emitted > best.Emitted) best = retry;
                }
            } catch { }
        }

        sw.Stop();
        var json = new StringBuilder(best.Text.Length + 192);
        json.Append("{\"ok\":true,\"engine\":");
        AppendJsonString(json, best.Engine ?? "uia");
        json.Append(",\"ms\":");
        json.Append(sw.ElapsedMilliseconds);
        json.Append(",\"nodes\":");
        json.Append(best.Emitted);
        json.Append(",\"total\":");
        json.Append(best.Visited);
        json.Append(",\"truncated\":");
        json.Append(best.Truncated ? "true" : "false");
        json.Append(",\"chars\":");
        json.Append(best.Text.Length);
        json.Append(",\"text\":");
        AppendJsonString(json, best.Text);
        json.Append('}');
        return json.ToString();
    }
}
'@

$useCSharp = $false
try {
  $refs = @(
    [System.Windows.Automation.AutomationElement].Assembly.Location,
    [System.Windows.Automation.ControlType].Assembly.Location,
    [System.Windows.Rect].Assembly.Location,
    [Accessibility.IAccessible].Assembly.Location
  ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
  Add-Type -ReferencedAssemblies $refs -TypeDefinition $csharp
  $useCSharp = $true
} catch {
  $ex = $_.Exception
  while ($null -ne $ex.InnerException) { $ex = $ex.InnerException }
  [Console]::Error.WriteLine("csharp compile fallback: $($ex.GetType().Name): $($ex.Message)")
  $useCSharp = $false
}

function Write-Reply($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}

function Build-PowerShellFallback($hwnd) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root) { return $null }

  $cond = [System.Windows.Automation.Condition]::TrueCondition
  $sw = [Diagnostics.Stopwatch]::StartNew()

  $cache = New-Object System.Windows.Automation.CacheRequest
  $cache.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $cache.Add([System.Windows.Automation.AutomationElement]::LocalizedControlTypeProperty)
  $cache.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $cache.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $cache.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  $cache.Add([System.Windows.Automation.AutomationElement]::IsPasswordProperty)
  $cache.TreeFilter = $cond

  $elements = $null
  $cache.Push()
  try {
    $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  } finally {
    $cache.Pop()
  }
  if ($null -eq $elements) { return $null }

  $paneId = [System.Windows.Automation.ControlType]::Pane.Id
  $groupId = [System.Windows.Automation.ControlType]::Group.Id
  $customId = [System.Windows.Automation.ControlType]::Custom.Id

  $sb = New-Object System.Text.StringBuilder
  $emitted = 0
  $total = $elements.Count
  $limit = [Math]::Min($total, 2500)

  for ($i = 0; $i -lt $limit; $i++) {
    $el = $null
    try { $el = $elements.Item($i) } catch { continue }
    if ($null -eq $el) { continue }

    $name = ''
    $kind = ''
    $ctId = -1
    $enabled = $true
    $offscreen = $false
    $password = $false
    try { $name = $el.Cached.Name } catch { }
    try { $kind = $el.Cached.LocalizedControlType } catch { }
    try {
      $ct = $el.Cached.ControlType
      if ($null -ne $ct) {
        $ctId = $ct.Id
        if ([string]::IsNullOrWhiteSpace($kind)) { $kind = $ct.ProgrammaticName -replace '^ControlType\.', '' }
      }
    } catch { }
    if ([string]::IsNullOrWhiteSpace($kind)) { $kind = 'Element' }
    try { $enabled = $el.Cached.IsEnabled } catch { }
    try { $offscreen = $el.Cached.IsOffscreen } catch { }
    try { $password = $el.Cached.IsPassword } catch { }

    if ([string]::IsNullOrWhiteSpace($name)) { $name = '' }
    $name = ($name -replace '\r?\n', ' ').Trim()

    if ($name -eq '' -and ($ctId -eq $paneId -or $ctId -eq $groupId -or $ctId -eq $customId -or $ctId -eq -1)) {
      continue
    }

    $states = New-Object System.Collections.Generic.List[string]
    if (-not $enabled) { $states.Add('disabled') }
    if ($offscreen) { $states.Add('offscreen') }
    if ($password) { $states.Add('password') }

    $descriptor = $kind
    if ($states.Count -gt 0) { $descriptor += ' (' + ($states -join ', ') + ')' }
    [void]$sb.AppendLine(($descriptor + ' ' + $name).TrimEnd())
    $emitted++
  }

  $sw.Stop()
  return @{
    ok        = $true
    engine    = 'ps-fallback'
    ms        = $sw.ElapsedMilliseconds
    nodes     = $emitted
    total     = $total
    truncated = $false
    chars     = $sb.Length
    text      = $sb.ToString().TrimEnd()
  }
}

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq '' -or $line -eq 'PING') { continue }
  if ($line -eq 'QUIT') { break }

  try {
    if ($useCSharp) {
      # Budget sized so a slow provider cannot outlast the caller's request
# timeout in uia.js (1500 ms). Measured: UIA-readable pages finish in
# 192-320 ms, and WorkBuddy's MSAA tree fits inside this envelope.
$json = [DshUiaExtractor]::ExtractJson([long]$line, 2500, 450, 120)
      [Console]::Out.WriteLine($json)
      [Console]::Out.Flush()
    } else {
      $reply = Build-PowerShellFallback ([IntPtr][long]$line)
      if ($null -eq $reply) { Write-Reply @{ ok = $false; error = 'no-element' } }
      else { Write-Reply $reply }
    }
  } catch {
    $ex = $_.Exception
    while ($null -ne $ex.InnerException) { $ex = $ex.InnerException }
    Write-Reply @{ ok = $false; error = "$($ex.GetType().Name): $($ex.Message)" }
  }
}

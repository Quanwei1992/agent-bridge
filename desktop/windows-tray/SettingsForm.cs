using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace AgentBridgeTray
{
    /// <summary>
    /// Minimal settings dialog for locating Node.js and the built bridge entry.
    /// It never displays or stores the per-start UI token.
    /// </summary>
    public sealed class SettingsForm : Form
    {
        private readonly TextBox _nodePath = new TextBox();
        private readonly TextBox _entryPath = new TextBox();
        private readonly TextBox _dataHome = new TextBox();
        private readonly Button _okButton = new Button();

        public SettingsForm(TraySettings current)
        {
            Settings = current.Clone();
            _nodePath.Text = Settings.NodePath;
            _entryPath.Text = Settings.BridgeEntry;
            _dataHome.Text = Settings.DataHome;

            Text = "Agent Bridge Tray Settings";
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            ClientSize = new Size(680, 210);

            var layout = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 3,
                RowCount = 5,
                Padding = new Padding(12),
            };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 86F));
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 84F));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 34F));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 34F));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 34F));
            layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 38F));

            AddRow(layout, 0, "node.exe", _nodePath, "Browse...", BrowseNode);
            AddRow(layout, 1, "Bridge entry", _entryPath, "Browse...", BrowseEntry);
            AddRow(layout, 2, "Data home", _dataHome, "Browse...", BrowseDataHome);

            var hint = new Label
            {
                AutoSize = true,
                Dock = DockStyle.Fill,
                ForeColor = SystemColors.GrayText,
                Text = "Data home is optional. Leave it empty to use the Agent Bridge default.",
                TextAlign = ContentAlignment.MiddleLeft,
            };
            layout.Controls.Add(hint, 0, 3);
            layout.SetColumnSpan(hint, 3);

            var buttons = new FlowLayoutPanel
            {
                Dock = DockStyle.Fill,
                FlowDirection = FlowDirection.RightToLeft,
                WrapContents = false,
            };

            _okButton.Text = "OK";
            _okButton.Width = 80;
            _okButton.Click += (_, _) => SaveAndClose();
            var cancel = new Button { Text = "Cancel", Width = 80, DialogResult = DialogResult.Cancel };
            buttons.Controls.Add(_okButton);
            buttons.Controls.Add(cancel);
            layout.Controls.Add(buttons, 0, 4);
            layout.SetColumnSpan(buttons, 3);

            Controls.Add(layout);
            AcceptButton = _okButton;
            CancelButton = cancel;
        }

        public TraySettings Settings { get; private set; }

        private static void AddRow(
            TableLayoutPanel layout,
            int row,
            string label,
            TextBox textBox,
            string buttonText,
            EventHandler browse)
        {
            var labelControl = new Label
            {
                Text = label,
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                TextAlign = ContentAlignment.MiddleLeft,
            };
            textBox.Dock = DockStyle.Fill;
            textBox.Margin = new Padding(0, 5, 6, 5);

            var browseButton = new Button
            {
                Text = buttonText,
                Dock = DockStyle.Fill,
                Margin = new Padding(0, 2, 0, 2),
            };
            browseButton.Click += browse;

            layout.Controls.Add(labelControl, 0, row);
            layout.Controls.Add(textBox, 1, row);
            layout.Controls.Add(browseButton, 2, row);
        }

        private void BrowseNode(object? sender, EventArgs e)
        {
            using (var dialog = new OpenFileDialog
            {
                Title = "Select node.exe",
                Filter = "node.exe|node.exe|Executable files|*.exe|All files|*.*",
                CheckFileExists = true,
                Multiselect = false,
            })
            {
                if (dialog.ShowDialog(this) == DialogResult.OK)
                {
                    _nodePath.Text = dialog.FileName;
                }
            }
        }

        private void BrowseEntry(object? sender, EventArgs e)
        {
            using (var dialog = new OpenFileDialog
            {
                Title = "Select dist/index.js",
                Filter = "JavaScript files|*.js|All files|*.*",
                CheckFileExists = true,
                Multiselect = false,
            })
            {
                if (dialog.ShowDialog(this) == DialogResult.OK)
                {
                    _entryPath.Text = dialog.FileName;
                }
            }
        }

        private void BrowseDataHome(object? sender, EventArgs e)
        {
            using (var dialog = new FolderBrowserDialog
            {
                Description = "Optional Agent Bridge data home",
                ShowNewFolderButton = true,
            })
            {
                if (dialog.ShowDialog(this) == DialogResult.OK)
                {
                    _dataHome.Text = dialog.SelectedPath;
                }
            }
        }

        private void SaveAndClose()
        {
            var nodePath = _nodePath.Text.Trim();
            var entryPath = _entryPath.Text.Trim();
            var dataHome = _dataHome.Text.Trim();

            if (!string.Equals(Path.GetExtension(nodePath), ".exe", StringComparison.OrdinalIgnoreCase)
                || !File.Exists(nodePath))
            {
                MessageBox.Show(
                    this,
                    "Select the node.exe executable.",
                    "Agent Bridge Tray",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            if (!File.Exists(entryPath))
            {
                MessageBox.Show(
                    this,
                    "Select the built dist/index.js file. Run bun run build first.",
                    "Agent Bridge Tray",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            if (dataHome.Length > 0 && !Path.IsPathRooted(dataHome))
            {
                MessageBox.Show(
                    this,
                    "The data home must be an absolute path.",
                    "Agent Bridge Tray",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            Settings = new TraySettings
            {
                NodePath = nodePath,
                BridgeEntry = entryPath,
                DataHome = dataHome,
            };
            DialogResult = DialogResult.OK;
            Close();
        }
    }
}

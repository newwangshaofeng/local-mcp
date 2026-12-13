<div align="center">

<h1>LocalMCP</h1>

<p><strong>クラウド版 Gemini・ChatGPT、マルチエンジン協調、リモート /ui ワークベンチをひとつにつなぐオープンソースデスクトップ</strong></p>

<p>ログイン不要トンネル · マルチエンジンセッション協調 · 5段階レスポンシブ /ui ワークベンチ · ミリ秒ファイル検索 · Cua 背景デスクトップ操作</p>

<p>
  <a href="https://github.com/newwangshaofeng/local-mcp/releases/latest"><img src="badges/version.svg" alt="version" /></a>
  <img src="badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli" alt="npx localmcp-cli" /></a>
  <a href="https://skillhub.cn/skills/localmcp"><img src="https://img.shields.io/badge/SkillHub-localmcp-151412?labelColor=dfb053" alt="SkillHub" /></a>
  <a href="https://clawhub.ai/skills/localmcp"><img src="https://img.shields.io/badge/ClawHub-localmcp-151412" alt="ClawHub" /></a>
  <a href="https://github.com/newwangshaofeng/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/newwangshaofeng/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="../LICENSE"><img src="badges/license.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/newwangshaofeng/local-mcp/stargazers"><img src="https://img.shields.io/github/stars/newwangshaofeng/local-mcp?style=flat&color=dfb053" alt="GitHub Stars" /></a>
</p>

<p>
  <a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <strong>日本語</strong>
</p>

<p>
  <a href="#ダウンロード">ダウンロード</a> · <a href="#コア機能">コア機能</a> · <a href="#使い方">使い方</a> · <a href="#内蔵ツールとスキル">内蔵ツール</a> · <a href="https://skillhub.cn/skills/localmcp">SkillHub</a> · <a href="https://github.com/newwangshaofeng/local-mcp/releases/latest">リリース一覧</a> · <a href="https://github.com/newwangshaofeng/local-mcp/issues">不具合報告</a>
</p>

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-ja.webp" width="820" alt="LocalMCP ワンクリック接続と URL コピーのデモ" />
</p>
<p align="center"><sub>Step 01 · ワンクリックでスマートトンネル接続＆URL コピー（シークレットキーは標準でマスク保護）</sub></p>


<br>

## ダウンロード

### デスクトップ版（ランタイム・トンネル・検索エンジン同梱）

| OS | 種類 | 直接ダウンロード（常に最新版） |
| :--- | :--- | :--- |
| Windows x64 | インストーラー版（MSI サイレント更新対応） | [LocalMCP-win-x64.msi](https://github.com/newwangshaofeng/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| Windows x64 | ポータブル版（ZIP） | [LocalMCP-win-x64-portable.zip](https://github.com/newwangshaofeng/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| macOS Apple Silicon (M1–M4) | ディスクイメージ（DMG） | [LocalMCP-mac-arm64.dmg](https://github.com/newwangshaofeng/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |

> 過去版 / `SHA256SUMS.txt`：[GitHub Releases](https://github.com/newwangshaofeng/local-mcp/releases/latest) · macOS 未署名：`システム設定 > プライバシーとセキュリティ > このまま開く`

**旧バージョンの Windows ポータブル版を更新する場合。** 更新ボタンを押すと ZIP が開いたり、解凍アプリの選択画面が表示されたりする場合は、システムトレイから LocalMCP を終了してください。上の表から最新版の ZIP をダウンロードして新しいフォルダーに展開し、旧フォルダーの `data/` を新しい `LocalMCP.exe` と同じ階層にコピーしてから起動してください。設定を確認するまで旧フォルダーを残しておいてください。v0.2.5 以降は上書き更新に対応しています。

- **Agent 自動導入**：[AGENT_SETUP.md](AGENT_SETUP.md)（導入 > 起動 > FRP 設定）

```text
https://raw.githubusercontent.com/newwangshaofeng/local-mcp/main/docs/AGENT_SETUP.md を読み込み、この端末（または指定の Linux ホスト）へ LocalMCP を自動導入・起動してください
```

- **CLI（Node >= 24）**：[CLI_JA.md](CLI_JA.md)（`npm i -g localmcp-cli` > `localmcp` > `status / ui / stop`）

<br>

## 使い方

### 1. 起動して URL をコピー

`アプリ起動 > 中央リング > URL コピー` · モバイル：`スマホリモコン > QR 読取`

### 2. クラウド AI に連携

<details open>
<summary><strong>Gemini</strong>（カスタマイズ > URL 貼付 > 連携確定）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-ja.webp" width="820" alt="Gemini Web での LocalMCP 連携デモ" />
</p>
</details>

<details>
<summary><strong>ChatGPT</strong>（プラグイン > カスタム MCP 追加 > 認証なし）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-ja.webp" width="820" alt="ChatGPT Web での LocalMCP 連携デモ" />
</p>
</details>

### 3. チャットでリアルタイム操作

`@LocalMCP 入力 > 状態確認 / ファイル検索 / コマンド実行`（閉じるとトレイ常駐）

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-ja.webp" width="820" alt="Gemini チャットで @LocalMCP を実行するデモ" />
</p>

<details>
<summary><strong>活用のポイント（URL の秘密保持 · ウィンドウを閉じて省メモリ常駐 · 固定 URL · AGENTS.md と常用スキル固定）</strong></summary>
<br>

- **接続 URL は自分専用に保管**：標準の一時暗号化 URL は切断すると失効し許可フォルダのみを公開しますが、`secret-key` を含む URL は端末の鍵と同等です。第三者へ共有せず、万一漏洩した際は「ランダム」でキーを更新すれば旧 URL を即座に無効化できます。
- **ウィンドウを閉じて省メモリ常駐**：接続中に右上の `×` を閉じても切断されず、UI メモリを自動解放してシステムトレイで軽量動作を続けます。
- **専用 URL を固定して再登録不要に**：Cloudflare ドメイン連携、または「設定 → カスタム FRP」の Agent 自動設定指示を使えば、再起動後も同じ URL で接続できます。
- **標準ルールと常用スキルを優先同期**：`05 ガイド` で `AGENTS.md` を関連付け、`06 スキル` で最大 10 個の常用スキルをピン留めすると、接続時にクラウド AI へ優先共有されます。

</details>

<br>

## コア機能

### マルチエンジン・クロスセッション協調
**Antigravity**、**Gemini CLI**、**Cursor**、**Codex**、**Claude Code**、**OpenCode**、**Kimi**、**Qwen Code**、**Droid**、**WorkBuddy** の 10 コアエンジンを単一コントロールプレーンで統合検出・制御します。内蔵 ACP カタログは **Auggie**、**Cline**、**GitHub Copilot CLI**、**Qoder**、**Kiro**、**Goose** も必要に応じて検出し、デスクトップアダプターはインストール済みの **DSH**、**ZCode**、**Windsurf** も自動で拾います。
- **セッション間のタスク指示と結果回収**：`agent_dispatch` で別エンジンやワークスペースへ作業を委譲し、`agent_result` / `agent_notify` で構造化された完了結果と通知を受け取れます。
- **共有プロジェクト登録**：`agent_project` で同一の作業ディレクトリを横断的に一覧・作成・登録でき、各エンジンが常に同じワークスペースを開きます。
- **分単位の階層クォータリングと稼働監視**：各エンジンの利用可否、認証状態、分単位の階層クォータリングを共有 ACP Client アダプター経由で一覧把握できます。

### タスクボード
デスクトップ版「04 エージェント」配下の 5 列ボードで、エンジンをまたぐタスクを投入から完了まで一画面で追跡します。
- **5 つの状態列**：待機中・実行中・承認待ち・完了・失敗 / キャンセルを横並びで表示し、列見出しに状態ドットとリアルタイム件数を表示します。
- **実行タイムライン**：カードを開くと、投入・ファイル読み書き・コマンド実行・承認待ちから最終サマリーまでの各ステップを時系列で確認できます。
- **カード上で許可 / 拒否**：権限要求のあるタスクは「承認待ち」へ移動し、カード上で許可または拒否するとエンジンがそのまま続行します。
- **ボード内で投入と絞り込み**：タイトル検索、エンジン / 状態 / プロジェクトでの絞り込み、自動更新に対応し、ボードから直接新しいタスクを投入できます。稼働中の件数は左ナビにも表示されます。

### リモートワークベンチ（`/ui`）
スマートフォン・タブレット・デスクトップ向けの 5 段階レスポンシブ Web ワークベンチ。ローカル環境からも暗号化トンネル経由でもシームレスに操作できます。
- **デバイスポータルと複数端末エントリ**：ルートを開くとサービス INDEX が表示され、各端末は `/remote/chat/<デバイス ID>` で個別にアクセスできます。1 本のトンネルで複数ホストを扱えます。
- **ミリ秒セッション検索＆ファイル編集**：横断的なセッション高速検索に加え、ブラウザ上でファイル閲覧・編集が可能です。
- **メディアストリーミング＆Web ターミナル**：WebP 画像最適化プレビュー、HTTP `206` レンジ対応の動画・音声ストリーミング、対話型オンラインターミナルを標準搭載。
- **モバイルワンタップ接続**：デスクトップ版の「スマホリモコン」から QR コードを読み取るだけで、認証済みの対象端末 `/ui` へ即座にアクセスできます。

<br>

## 内蔵ツールとスキル

OS に応じて必要なツールのみを自動公開し、`GUIDE.md` ルールと多言語ローカルスキル（`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`）を自動同期します。

<details>
<summary><strong>内蔵ツール・スキル一覧を見る</strong></summary>

<br>

| カテゴリ | ツール / スキル | 説明 |
| :--- | :--- | :--- |
| ファイル・検索 | `list_directory` | 許可フォルダ内の一覧を取得 |
| ファイル・検索 | `read_file` | ファイル内容を読み取り |
| ファイル・検索 | `write_file` | ファイルの新規作成・上書き |
| ファイル・検索 | `edit_file` | 指定箇所の部分置換 |
| ファイル・検索 | `apply_patch` | 複数ファイルへのパッチ適用 |
| ファイル・検索 | `batch_files` | 複数ファイルの読み書き・編集を 1 回で一括実行 |
| ファイル・検索 | `transfer_file` | 端末間のファイル転送 |
| ファイル・検索 | `search_files` | Windows Everything IPC / macOS Spotlight による高速検索 |
| シェル・中継 | `computer_status` | 端末状態と稼働情報の取得 |
| シェル・中継 | `code_diagnostics` | コード診断・エラー情報の取得 |
| シェル・中継 | `run_shell` / `run_powershell` / `run_command` | 制御付きコマンド実行 |
| シェル・中継 | `expose_port` | SSH 不要のローカルポート＆逆中継プレビュー |
| シェル・中継 | `self_update` | 無瞬断インプレース再読込＆SHA-256 サイレント更新 |
| 背景操作 | `desktop_inspect` | フォーカスを奪わずに UI ツリーを読み取り |
| 背景操作 | `desktop_act` | 背景クリック・入力およびポインタ補完 |
| 背景操作 | `take_screenshot` | 画面・ウィンドウのスクリーンショット取得 |
| 背景操作 | `open_target` | ローカルファイル・アプリ・URL を開く |
| 背景操作 | `run_applescript` | macOS ネイティブ AppleScript 操作 |
| マルチエージェント | `agent_list` / `agent_register` | ローカルエージェントセッションの検出・登録 |
| マルチエージェント | `agent_project` | エンジンをまたいだプロジェクトの一覧・作成・登録 |
| マルチエージェント | `agent_dispatch` / `agent_result` / `agent_notify` | セッション間のタスク指示・結果取得・通知 |
| スキルパック | `localmcp-mesh` | マルチエージェント協調スキルパック |
| スキルパック | `localmcp-calendar` | ローカル予定・リマインダースキルパック（Windows + macOS） |

</details>

<br>

## コミュニティ

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) — 最新アップデート・フィードバック
- **GitHub Issues**: [github.com/newwangshaofeng/local-mcp/issues](https://github.com/newwangshaofeng/local-mcp/issues) — 不具合報告・機能要望
- **LINUX DO**: [linux.do](https://linux.do) — 開発者・AI ビルダー向けのコミュニティ

<br>

## Star History

<a href="https://www.star-history.com/#newwangshaofeng/local-mcp&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=newwangshaofeng/local-mcp&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=newwangshaofeng/local-mcp&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=newwangshaofeng/local-mcp&type=Date" />
 </picture>
</a>

<br>

## ライセンスと連絡先

`secret-key` を含む接続 URL は端末の操作権限に直結するため、ご自身の信頼できるクライアントのみで使用してください。

本プロジェクトは [Apache License 2.0](../LICENSE) の下で公開されています（Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)）。ライセンス第 4(d) 項に従い、再配布および派生物には [NOTICE](../NOTICE) 帰属ファイルを保持してください。同梱バイナリおよび依存ライブラリの表記は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。

**Tong Li（QuietPhoenix）** による個人設計・メンテナンスです。**AI / Agent エンジニアリング関連の採用・チーム参画**や技術相談は、X [@sses_alain](https://x.com/sses_alain) または [www.quietphoenix.top](https://www.quietphoenix.top) までお気軽にご連絡ください。

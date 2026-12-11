package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// ---------------------------------------------------------------------------
// Shared JSON fast helpers & typed OpenAI chat translation structs
// ---------------------------------------------------------------------------

var (
	jsonNullLiteral        = []byte("null")
	defaultAnthropicSchema = json.RawMessage(`{"type":"object"}`)
	defaultResponsesSchema = json.RawMessage(`{"type":"object","properties":{}}`)
	emptyJSONObjectRaw     = json.RawMessage(`{}`)
	streamOptsIncludeUsage = &openAIChatStreamOpts{IncludeUsage: true}
	anthropicStopEndTurn   = "end_turn"
	anthropicStopMaxTokens = "max_tokens"
	anthropicStopToolUse   = "tool_use"
	anthropicStopRefusal   = "refusal"
)

func firstJSONByte(raw []byte) byte {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) {
		return 0
	}
	return raw[i]
}

func isJSONNullOrEmpty(raw []byte) bool {
	if len(raw) == 0 {
		return true
	}
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) == 0 || bytes.Equal(trimmed, jsonNullLiteral)
}

// unmarshalJSONString decodes a JSON string slice, taking the SWAR ASCII
// fast path when the raw token contains neither escapes nor non-ASCII bytes.
func unmarshalJSONString(raw []byte) (string, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '"' {
		return "", false
	}
	if end, esc, nonASCII, ok := scanJSONString(raw, i); ok && !esc && !nonASCII && skipJSONWS(raw, end) == len(raw) {
		return string(raw[i+1 : end-1]), true
	}
	var s string
	if json.Unmarshal(raw[i:], &s) != nil {
		return "", false
	}
	return s, true
}

func isCompactJSON(raw []byte) bool {
	for i := 0; i < len(raw); {
		switch raw[i] {
		case ' ', '\t', '\n', '\r':
			return false
		case '"':
			end, _, _, ok := scanJSONString(raw, i)
			if !ok {
				return false
			}
			i = end
		default:
			i++
		}
	}
	return true
}

func compactJSONString(raw []byte) string {
	if isJSONNullOrEmpty(raw) {
		return "{}"
	}
	if isCompactJSON(raw) {
		return string(raw)
	}
	var buf bytes.Buffer
	buf.Grow(len(raw))
	if err := json.Compact(&buf, raw); err == nil {
		return buf.String()
	}
	return string(raw)
}

type openAIChatStreamOpts struct {
	IncludeUsage bool `json:"include_usage"`
}

type openAIChatMsg struct {
	Role       string               `json:"role"`
	Content    any                  `json:"content"`
	ToolCallID string               `json:"tool_call_id,omitempty"`
	ToolCalls  []openAIChatToolCall `json:"tool_calls,omitempty"`
}

type openAIAssistantMsg struct {
	Role      string               `json:"role"`
	Content   string               `json:"content,omitempty"`
	ToolCalls []openAIChatToolCall `json:"tool_calls,omitempty"`
}

type openAIChatToolCall struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function openAIChatToolFn `json:"function"`
}

type openAIChatToolFn struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type openAITextPart struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type openAIImageURL struct {
	URL    string `json:"url"`
	Detail string `json:"detail,omitempty"`
}

type openAIImagePart struct {
	Type     string         `json:"type"`
	ImageURL openAIImageURL `json:"image_url"`
}

type openAIFileData struct {
	FileData string `json:"file_data"`
	Filename string `json:"filename"`
}

type openAIFilePart struct {
	Type   string         `json:"type"`
	File   openAIFileData `json:"file"`
	FileID string         `json:"file_id"`
}

type openAIToolChoiceFn struct {
	Name string `json:"name"`
}

type openAIToolChoiceNamed struct {
	Type     string             `json:"type"`
	Function openAIToolChoiceFn `json:"function"`
}

type openAIAnthropicToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type openAIAnthropicTool struct {
	Type     string                 `json:"type"`
	Function openAIAnthropicToolDef `json:"function"`
}

type openAIAnthropicChatReq struct {
	Model         string                `json:"model"`
	Messages      []any                 `json:"messages"`
	MaxTokens     uint64                `json:"max_tokens"`
	Stop          []string              `json:"stop,omitempty"`
	Temperature   *float64              `json:"temperature,omitempty"`
	TopP          *float64              `json:"top_p,omitempty"`
	Tools         []openAIAnthropicTool `json:"tools,omitempty"`
	ToolChoice    any                   `json:"tool_choice,omitempty"`
	Stream        bool                  `json:"stream,omitempty"`
	StreamOptions *openAIChatStreamOpts `json:"stream_options,omitempty"`
}

// ---------------------------------------------------------------------------
// Anthropic Messages request shape (inbound from the client)
// ---------------------------------------------------------------------------

type anthropicRequest struct {
	Model         string          `json:"model"`
	Messages      []anthropicMsg  `json:"messages"`
	MaxTokens     uint64          `json:"max_tokens"`
	System        json.RawMessage `json:"system"` // string or [{type:"text",...}]
	StopSequences []string        `json:"stop_sequences"`
	Stream        bool            `json:"stream"`
	Temperature   *float64        `json:"temperature"`
	TopP          *float64        `json:"top_p"`
	TopK          *int            `json:"top_k"`
	Tools         []anthropicTool `json:"tools"`
	ToolChoice    json.RawMessage `json:"tool_choice"`
	// Fields Claude Code sends that OpenAI-compatible backends reject.
	// They are consumed here, never forwarded.
	Metadata          json.RawMessage `json:"metadata"`
	Thinking          json.RawMessage `json:"thinking"`
	ContextManagement json.RawMessage `json:"context_management"`
	OutputConfig      json.RawMessage `json:"output_config"`
	ServiceTier       string          `json:"service_tier"`
}

type anthropicMsg struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"` // string or block array
	ClearAt string          `json:"clear_at"`
}

type anthropicTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`
}

// anthropicContentBlock is one block of a content array.
type anthropicContentBlock struct {
	Type string `json:"type"`
	// text
	Text string `json:"text,omitempty"`
	// tool_use
	ID    string          `json:"id,omitempty"`
	Name  string          `json:"name,omitempty"`
	Input json.RawMessage `json:"input,omitempty"`
	// tool_result
	ToolUseID string          `json:"tool_use_id,omitempty"`
	Content   json.RawMessage `json:"content,omitempty"`
	// image
	Source *anthropicImageSource `json:"source,omitempty"`
	// thinking (stripped on inbound)
	Thinking  string `json:"thinking,omitempty"`
	Signature string `json:"signature,omitempty"`
}

type anthropicImageSource struct {
	Type      string `json:"type"` // base64 or url
	MediaType string `json:"media_type"`
	Data      string `json:"data"`
	URL       string `json:"url"`
}

// anthropicImagePart validates client-supplied image references without fetching
// URLs. Tool-result images use the same conversion as ordinary user images.
func anthropicImagePart(source *anthropicImageSource) (openAIImagePart, error) {
	if source == nil {
		return openAIImagePart{}, errors.New("image source is required")
	}
	var imageURL string
	switch source.Type {
	case "url":
		parsed, err := url.Parse(source.URL)
		if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "https" && parsed.Scheme != "http") || strings.TrimSpace(source.URL) != source.URL {
			return openAIImagePart{}, errors.New("image URL must be an absolute HTTP or HTTPS URL")
		}
		imageURL = source.URL
	case "base64":
		switch source.MediaType {
		case "image/jpeg", "image/png", "image/gif", "image/webp":
		default:
			return openAIImagePart{}, errors.New("unsupported image media_type")
		}
		if source.Data == "" {
			return openAIImagePart{}, errors.New("image base64 data is required")
		}
		if size, err := io.Copy(io.Discard, base64.NewDecoder(base64.StdEncoding.Strict(), strings.NewReader(source.Data))); err != nil || size == 0 {
			return openAIImagePart{}, errors.New("invalid image base64 data")
		}
		imageURL = "data:" + source.MediaType + ";base64," + source.Data
	default:
		return openAIImagePart{}, errors.New("unsupported image source type")
	}
	return openAIImagePart{Type: "image_url", ImageURL: openAIImageURL{URL: imageURL}}, nil
}

// ---------------------------------------------------------------------------
// Request translation: Anthropic → OpenAI chat completions
// ---------------------------------------------------------------------------

// anthropicTranslate decodes and converts a Messages request body into a typed
// OpenAI chat-completions request struct for marshaling without intermediate
// map[string]any trees.
func anthropicTranslate(body []byte) (openAIAnthropicChatReq, *anthropicRequest, error) {
	var req anthropicRequest
	if err := json.Unmarshal(body, &req); err != nil {
		return openAIAnthropicChatReq{}, nil, errors.New("invalid request JSON")
	}
	if req.Model == "" {
		return openAIAnthropicChatReq{}, nil, errors.New("model is required")
	}
	if len(req.Messages) == 0 {
		return openAIAnthropicChatReq{}, nil, errors.New("messages is required and must be non-empty")
	}
	if req.MaxTokens == 0 {
		return openAIAnthropicChatReq{}, nil, errors.New("max_tokens is required and must be greater than zero")
	}
	// Keep one leading system message for chat backends that don't accept
	// mid-conversation system roles. Never carry expired turn-scoped text forward.
	var systemParts []string
	if system, _ := anthropicSystem(req.System); system != "" {
		systemParts = append(systemParts, system)
	}
	lastUser := -1
	hasInlineSystem := false
	for i := len(req.Messages) - 1; i >= 0; i-- {
		role := req.Messages[i].Role
		if lastUser < 0 && role == "user" {
			lastUser = i
		} else if role == "system" {
			hasInlineSystem = true
		}
	}
	reserveSystem := len(systemParts) > 0 || hasInlineSystem
	extra := 0
	if reserveSystem {
		extra = 1
	}
	messages := make([]any, extra, len(req.Messages)+extra)
	for i, message := range req.Messages {
		if message.Role == "system" {
			text, err := anthropicInlineSystem(message)
			if err != nil {
				return openAIAnthropicChatReq{}, nil, err
			}
			if text != "" && (message.ClearAt == "" || i > lastUser) {
				systemParts = append(systemParts, text)
			}
			continue
		}
		var err error
		messages, err = appendAnthropicMessage(messages, message)
		if err != nil {
			return openAIAnthropicChatReq{}, nil, err
		}
	}
	if len(systemParts) > 0 {
		sysText := systemParts[0]
		if len(systemParts) > 1 {
			sysText = strings.Join(systemParts, "\n\n")
		}
		messages[0] = openAIChatMsg{Role: "system", Content: sysText}
	} else if reserveSystem {
		messages = messages[1:]
	}
	if len(messages) == 0 {
		messages = nil
	}
	out := openAIAnthropicChatReq{
		Model:       req.Model,
		Messages:    messages,
		MaxTokens:   req.MaxTokens,
		Stop:        req.StopSequences,
		Temperature: req.Temperature,
		TopP:        req.TopP,
	}
	// top_k has no chat-completions equivalent; deliberately dropped.
	if len(req.Tools) > 0 {
		tools := make([]openAIAnthropicTool, 0, len(req.Tools))
		for _, t := range req.Tools {
			if t.Name == "" {
				continue
			}
			schema := t.InputSchema
			if isJSONNullOrEmpty(schema) {
				schema = defaultAnthropicSchema
			}
			tools = append(tools, openAIAnthropicTool{
				Type: "function",
				Function: openAIAnthropicToolDef{
					Name:        t.Name,
					Description: t.Description,
					Parameters:  schema,
				},
			})
		}
		if len(tools) > 0 {
			out.Tools = tools
			if choice, err := anthropicToolChoice(req.ToolChoice); err == nil && choice != nil {
				out.ToolChoice = choice
			}
		}
	}
	if req.Stream {
		out.Stream = true
		out.StreamOptions = streamOptsIncludeUsage
	}
	return out, &req, nil
}

// anthropicToOpenAIJSON converts and encodes a Messages request body directly
// from typed structs into OpenAI chat-completions JSON.
func anthropicToOpenAIJSON(body []byte) ([]byte, *anthropicRequest, error) {
	chat, parsed, err := anthropicTranslate(body)
	if err != nil {
		return nil, nil, err
	}
	encoded, err := json.Marshal(&chat)
	if err != nil {
		return nil, nil, err
	}
	return encoded, parsed, nil
}

// anthropicToOpenAI converts a Messages request body into a generic map shape.
func anthropicToOpenAI(body []byte) (map[string]any, *anthropicRequest, error) {
	encoded, parsed, err := anthropicToOpenAIJSON(body)
	if err != nil {
		return nil, nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, nil, err
	}
	return out, parsed, nil
}

// joinAnthropicText returns the concatenated text of blocks without allocating
// a strings.Builder when zero or one matching text block is present.
type textAccumulator struct {
	first string
	count int
	sb    strings.Builder
}

func (a *textAccumulator) add(s string) {
	if s == "" {
		return
	}
	switch a.count {
	case 0:
		a.first = s
	case 1:
		a.sb.Grow(len(a.first) + len(s))
		a.sb.WriteString(a.first)
		a.sb.WriteString(s)
	default:
		a.sb.WriteString(s)
	}
	a.count++
}

func (a *textAccumulator) string() string {
	if a.count <= 1 {
		return a.first
	}
	return a.sb.String()
}

func (a *textAccumulator) hasText() bool {
	return a.count > 0
}

// anthropicSystem folds the string-or-blocks system field into one string.
// Block-level cache_control is consumed, not forwarded.
func anthropicSystem(raw json.RawMessage) (string, bool) {
	fb := firstJSONByte(raw)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(raw)) {
		return "", false
	}
	if fb == '"' {
		return unmarshalJSONString(raw)
	}
	if fb != '[' {
		return "", false
	}
	var blocks []anthropicContentBlock
	if json.Unmarshal(raw, &blocks) != nil {
		return "", false
	}
	var acc textAccumulator
	for _, b := range blocks {
		if b.Type == "text" {
			acc.add(b.Text)
		}
	}
	return acc.string(), true
}

// anthropicInlineSystem accepts only text. Chat completions cannot represent
// Anthropic tool additions or removals embedded in a system message.
func anthropicInlineSystem(m anthropicMsg) (string, error) {
	if m.ClearAt != "" && m.ClearAt != "next_user_message" {
		return "", errors.New("unsupported clear_at for system message")
	}
	fb := firstJSONByte(m.Content)
	if fb == '"' {
		if text, ok := unmarshalJSONString(m.Content); ok {
			return text, nil
		}
	}
	if fb != '[' {
		return "", errors.New("system message content must be a string or an array of text blocks")
	}
	var blocks []anthropicContentBlock
	if err := json.Unmarshal(m.Content, &blocks); err != nil {
		return "", errors.New("system message content must be a string or an array of text blocks")
	}
	var acc textAccumulator
	for _, block := range blocks {
		if block.Type != "text" {
			return "", errors.New("system messages support only text blocks")
		}
		acc.add(block.Text)
	}
	return acc.string(), nil
}

// appendAnthropicMessage converts one Anthropic conversation turn into zero or
// more OpenAI messages appended onto dst:
//   - user text/image blocks → one user message (string or part array)
//   - user tool_result blocks → one OpenAI tool message each; image-bearing
//     results also retain their ordered content in a labeled user image group
//   - assistant text → one assistant message
//   - assistant tool_use blocks → tool_calls on the assistant message
//
// Inbound thinking blocks (with signature) and cache_control markers are
// dropped: backends cannot verify them and reject unknown fields.
func appendAnthropicMessage(dst []any, m anthropicMsg) ([]any, error) {
	if m.Role != "user" && m.Role != "assistant" {
		return nil, errors.New("message role must be user or assistant")
	}
	fb := firstJSONByte(m.Content)
	// Plain string content is the common fast path.
	if fb == '"' {
		if s, ok := unmarshalJSONString(m.Content); ok {
			if s == "" {
				return dst, nil
			}
			return append(dst, openAIChatMsg{Role: m.Role, Content: s}), nil
		}
	}
	if fb != '[' {
		return nil, errors.New("message content must be a string or an array of content blocks")
	}
	var blocks []anthropicContentBlock
	if err := json.Unmarshal(m.Content, &blocks); err != nil {
		return nil, errors.New("message content must be a string or an array of content blocks")
	}
	if m.Role == "assistant" {
		var text textAccumulator
		var toolCalls []openAIChatToolCall
		for _, b := range blocks {
			switch b.Type {
			case "text":
				text.add(b.Text)
			case "tool_use":
				toolCalls = append(toolCalls, openAIChatToolCall{
					ID:   b.ID,
					Type: "function",
					Function: openAIChatToolFn{
						Name:      b.Name,
						Arguments: compactJSONString(b.Input),
					},
				})
			case "image":
				return nil, errors.New("image blocks are only supported in user messages")
			case "thinking":
				// Dropped: signatures are Anthropic-side and cannot be
				// replayed against a different upstream.
			}
		}
		if !text.hasText() && len(toolCalls) == 0 {
			return dst, nil
		}
		return append(dst, openAIAssistantMsg{
			Role:      "assistant",
			Content:   text.string(),
			ToolCalls: toolCalls,
		}), nil
	}
	// user / tool-result path: emit tool results directly into dst before any
	// trailing user message, and materialize userParts only if an image appears.
	var userText textAccumulator
	hasUserTextBlock := false
	hasUserImage := false
	var userParts []any
	ensureUserParts := func(beforeIdx int) {
		if hasUserImage {
			return
		}
		hasUserImage = true
		userParts = make([]any, 0, len(blocks)+2)
		for j := range beforeIdx {
			if blocks[j].Type == "text" {
				userParts = append(userParts, openAITextPart{Type: "text", Text: blocks[j].Text})
			}
		}
	}
	for i, b := range blocks {
		switch b.Type {
		case "text":
			hasUserTextBlock = true
			if hasUserImage {
				userParts = append(userParts, openAITextPart{Type: "text", Text: b.Text})
			} else {
				userText.add(b.Text)
			}
		case "image":
			part, err := anthropicImagePart(b.Source)
			if err != nil {
				return nil, err
			}
			ensureUserParts(i)
			userParts = append(userParts, part)
		case "tool_result":
			if b.ToolUseID == "" {
				return nil, errors.New("tool_result tool_use_id is required")
			}
			content := ""
			cfb := firstJSONByte(b.Content)
			switch {
			case cfb == 0 || (cfb == 'n' && isJSONNullOrEmpty(b.Content)):
			case cfb == '"':
				if cs, ok := unmarshalJSONString(b.Content); ok {
					content = cs
					break
				}
				return nil, errors.New("tool_result content must be a string or an array of text and image blocks")
			case cfb == '[':
				var cb []anthropicContentBlock
				if err := json.Unmarshal(b.Content, &cb); err != nil {
					return nil, errors.New("tool_result content must be a string or an array of text and image blocks")
				}
				var sb textAccumulator
				var parts []any
				hasImage := false
				for j, part := range cb {
					switch part.Type {
					case "text":
						sb.add(part.Text)
						if hasImage {
							parts = append(parts, openAITextPart{Type: "text", Text: part.Text})
						}
					case "image":
						image, err := anthropicImagePart(part.Source)
						if err != nil {
							return nil, err
						}
						if !hasImage {
							hasImage = true
							parts = make([]any, 0, len(cb))
							for k := range j {
								parts = append(parts, openAITextPart{Type: "text", Text: cb[k].Text})
							}
						}
						parts = append(parts, image)
					default:
						return nil, errors.New("tool_result content only supports text and image blocks")
					}
				}
				content = sb.string()
				if hasImage {
					// OpenAI tool messages cannot carry images. Repeat the text
					// alongside the images to preserve their original ordering,
					// with explicit boundaries tying each group to its call ID.
					ensureUserParts(i)
					userParts = append(userParts, openAITextPart{Type: "text", Text: "Tool result for tool_call_id " + b.ToolUseID + ":"})
					userParts = append(userParts, parts...)
					userParts = append(userParts, openAITextPart{Type: "text", Text: "End tool result for tool_call_id " + b.ToolUseID + "."})
				}
			default:
				return nil, errors.New("tool_result content must be a string or an array of text and image blocks")
			}
			dst = append(dst, openAIChatMsg{
				Role:       "tool",
				ToolCallID: b.ToolUseID,
				Content:    content,
			})
		}
	}
	if hasUserImage {
		dst = append(dst, openAIChatMsg{Role: m.Role, Content: userParts})
	} else if hasUserTextBlock {
		dst = append(dst, openAIChatMsg{Role: m.Role, Content: userText.string()})
	}
	return dst, nil
}

// anthropicToolChoice converts the Messages tool_choice field. The Anthropic
// object form {"type":"tool","name":X} maps to OpenAI's specific-function
// form; "auto" and "any" map to "auto" and "required".
func anthropicToolChoice(raw json.RawMessage) (any, error) {
	fb := firstJSONByte(raw)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(raw)) {
		return nil, nil
	}
	if fb == '"' {
		if s, ok := unmarshalJSONString(raw); ok {
			switch s {
			case "auto":
				return "auto", nil
			case "any", "required":
				return "required", nil
			default:
				return nil, nil
			}
		}
	}
	var o struct {
		Type string `json:"type"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &o); err != nil {
		return nil, err
	}
	switch o.Type {
	case "auto":
		return "auto", nil
	case "any":
		return "required", nil
	case "tool":
		if o.Name == "" {
			return nil, errors.New("tool_choice tool requires a name")
		}
		return openAIToolChoiceNamed{
			Type:     "function",
			Function: openAIToolChoiceFn{Name: o.Name},
		}, nil
	}
	return nil, nil
}

// ---------------------------------------------------------------------------
// Response translation: OpenAI chat completion → Anthropic Messages
// ---------------------------------------------------------------------------

type anthropicUsage struct {
	InputTokens              uint64 `json:"input_tokens"`
	OutputTokens             uint64 `json:"output_tokens"`
	CacheCreationInputTokens int64  `json:"cache_creation_input_tokens"`
	CacheReadInputTokens     int64  `json:"cache_read_input_tokens"`
}

type anthropicBlockOut struct {
	Type string `json:"type"`
	// text
	Text string `json:"text,omitempty"`
	// thinking
	Thinking string `json:"thinking,omitempty"`
	// tool_use
	ID    string          `json:"id,omitempty"`
	Name  string          `json:"name,omitempty"`
	Input json.RawMessage `json:"input,omitempty"`
}

type anthropicMessageOut struct {
	ID           string              `json:"id"`
	Type         string              `json:"type"`
	Role         string              `json:"role"`
	Model        string              `json:"model"`
	Content      []anthropicBlockOut `json:"content"`
	StopReason   *string             `json:"stop_reason"`
	StopSequence *string             `json:"stop_sequence"`
	Usage        anthropicUsage      `json:"usage"`
}

type openAICompletionResp struct {
	ID      string `json:"id"`
	Created int64  `json:"created"`
	Model   string `json:"model"`
	Choices []struct {
		Message struct {
			Role      string          `json:"role"`
			Content   json.RawMessage `json:"content"`
			Refusal   string          `json:"refusal"`
			Reason    string          `json:"reasoning_content"`
			Reason2   string          `json:"reasoning"`
			ToolCalls []struct {
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"message"`
		FinishReason *string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens        uint64 `json:"prompt_tokens"`
		CompletionTokens    uint64 `json:"completion_tokens"`
		PromptTokensDetails struct {
			CachedTokens uint64 `json:"cached_tokens"`
		} `json:"prompt_tokens_details"`
	} `json:"usage"`
}

// openAIToAnthropic converts a chat-completions response body into a
// Messages response. model is the agent-facing verloc model id.
func openAIToAnthropic(body []byte, model string) ([]byte, error) {
	var resp openAICompletionResp
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, errors.New("invalid upstream response")
	}
	if len(resp.Choices) == 0 {
		return nil, errors.New("upstream response has no choices")
	}
	msg := &resp.Choices[0].Message
	blocks := make([]anthropicBlockOut, 0, 2+len(msg.ToolCalls))
	if msg.Reason != "" {
		blocks = append(blocks, anthropicBlockOut{Type: "thinking", Thinking: msg.Reason})
	} else if msg.Reason2 != "" {
		blocks = append(blocks, anthropicBlockOut{Type: "thinking", Thinking: msg.Reason2})
	}
	// content may be a string or a part array.
	var textStr string
	switch firstJSONByte(msg.Content) {
	case '"':
		textStr, _ = unmarshalJSONString(msg.Content)
	case '[':
		var parts []struct {
			Type    string `json:"type"`
			Text    string `json:"text"`
			Refusal string `json:"refusal"`
		}
		if json.Unmarshal(msg.Content, &parts) == nil {
			var acc textAccumulator
			for _, p := range parts {
				acc.add(p.Text)
				acc.add(p.Refusal)
			}
			textStr = acc.string()
		}
	}
	if textStr != "" || len(msg.ToolCalls) == 0 {
		blocks = append(blocks, anthropicBlockOut{Type: "text", Text: textStr})
	}
	for _, tc := range msg.ToolCalls {
		input := json.RawMessage(tc.Function.Arguments)
		if len(input) == 0 {
			input = emptyJSONObjectRaw
		}
		blocks = append(blocks, anthropicBlockOut{Type: "tool_use", ID: tc.ID, Name: tc.Function.Name, Input: input})
	}
	stop, stopSequence := anthropicStop(resp.Choices[0].FinishReason, resp.Model)
	out := anthropicMessageOut{
		ID:           "msg_" + resp.ID,
		Type:         "message",
		Role:         "assistant",
		Model:        model,
		Content:      blocks,
		StopReason:   stop,
		StopSequence: stopSequence,
	}
	if resp.Usage != nil {
		out.Usage = anthropicUsage{
			InputTokens:          resp.Usage.PromptTokens,
			OutputTokens:         resp.Usage.CompletionTokens,
			CacheReadInputTokens: int64(resp.Usage.PromptTokensDetails.CachedTokens),
		}
	}
	return json.Marshal(&out)
}

// anthropicStop maps an OpenAI finish_reason to Anthropic stop_reason +
// stop_sequence. Anthropic clients only accept the documented values.
func anthropicStop(finish *string, upstreamModel string) (*string, *string) {
	if finish == nil {
		return &anthropicStopEndTurn, nil
	}
	switch *finish {
	case "stop":
		// If the model stopped because it emitted one of the request's
		// stop sequences, Anthropic reports stop_reason "stop_sequence"
		// plus the sequence itself. The upstream does not tell us which
		// sequence matched, so end_turn is the honest default.
		return &anthropicStopEndTurn, nil
	case "length":
		return &anthropicStopMaxTokens, nil
	case "tool_calls", "function_call":
		return &anthropicStopToolUse, nil
	case "content_filter":
		return &anthropicStopRefusal, nil
	default:
		return &anthropicStopEndTurn, nil
	}
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// anthropicError writes a Messages-shaped error body. Claude Code matches
// recovery behaviour on the error message wording, so gateway-originated
// messages use the exact Anthropic phrasing where one exists.
func anthropicErrorType(status int) string {
	switch status {
	case 400:
		return "invalid_request_error"
	case 401:
		return "authentication_error"
	case 403:
		return "permission_error"
	case 404:
		return "not_found_error"
	case 413:
		return "request_too_large"
	case 429:
		return "rate_limit_error"
	case 500:
		return "api_error"
	case 529:
		return "overloaded_error"
	default:
		return "api_error"
	}
}

// anthropicErrorMessage maps gateway-internal messages onto the Anthropic
// error wording Claude Code recognizes for capability recovery.
func anthropicErrorMessage(status int, message string) string {
	switch message {
	case "unknown or disabled model":
		return "model: The requested model is not available. Use GET /v1/models to list enabled models."
	case "upstream retry budget exhausted":
		return "The upstream is temporarily overloaded. Please retry."
	}
	if status == 429 {
		return "The request exceeded a rate limit. Please retry after the indicated interval."
	}
	return message
}

// writeAnthropicError emits a Messages-shaped error response.
func writeAnthropicError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type": "error",
		"error": map[string]any{
			"type":    anthropicErrorType(status),
			"message": anthropicErrorMessage(status, message),
		},
	})
}

// ---------------------------------------------------------------------------
// count_tokens
// ---------------------------------------------------------------------------

// anthropicCountTokens is the char/4 estimate stub. Claude Code uses it for
// context display only; a real tokenizer is not required.
func anthropicCountTokens(body []byte) ([]byte, error) {
	// Rough byte-to-token estimate over the serialized request: 4 bytes per
	// token is the classic heuristic and errs on the high side of chars.
	buf := make([]byte, 0, 32)
	buf = append(buf, `{"input_tokens":`...)
	buf = strconv.AppendInt(buf, int64(len(body)/4), 10)
	buf = append(buf, '}')
	return buf, nil
}

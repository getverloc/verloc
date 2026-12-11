package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// ---------------------------------------------------------------------------
// OpenAI Responses API request shape (inbound from the client)
//
// The gateway serves /v1/responses by translating to a chat-completions body,
// mirroring how /v1/messages is served for Anthropic. Fields with no chat
// equivalent are either rejected (when honouring them silently would return a
// wrong answer) or accepted and ignored (when they carry no observable
// contract on the chat path). See responsesUnsupported for the reject list.
// ---------------------------------------------------------------------------

type responsesRequest struct {
	Model        string          `json:"model"`
	Input        json.RawMessage `json:"input"` // string or item array
	Instructions json.RawMessage `json:"instructions"`
	Stream       bool            `json:"stream"`
	MaxOutput    *uint64         `json:"max_output_tokens"`
	Temperature  *float64        `json:"temperature"`
	TopP         *float64        `json:"top_p"`
	Tools        []responsesTool `json:"tools"`
	ToolChoice   json.RawMessage `json:"tool_choice"`
	Parallel     *bool           `json:"parallel_tool_calls"`
	Text         *responsesText  `json:"text"`
	Reasoning    *struct {
		Effort string `json:"effort"`
	} `json:"reasoning"`
	// N is not part of the Responses API (it returns one generation).
	// Chat accepts it, so a client asking for several candidates would
	// silently receive one; reject instead.
	N *int `json:"n"`
	// Responses-only state fields. Presence is checked, not just value.
	PreviousResponseID json.RawMessage `json:"previous_response_id"`
	Conversation       json.RawMessage `json:"conversation"`
	Store              *bool           `json:"store"`
}

type responsesText struct {
	Format *responsesFormat `json:"format"`
}

type responsesFormat struct {
	Type   string          `json:"type"`
	Name   string          `json:"name"`
	Strict *bool           `json:"strict"`
	Schema json.RawMessage `json:"schema"`
}

// responsesTool is internally tagged (type + name at the top level), unlike
// chat's externally tagged {type:"function", function:{name,...}}.
type responsesTool struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
	Strict      *bool           `json:"strict"`
}

// responsesInputItem is one entry of the input array. A message item carries
// role+content; function_call and function_call_output correlate by call_id.
type responsesInputItem struct {
	Type    string          `json:"type"`
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
	// function_call
	CallID    string          `json:"call_id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
	// function_call_output
	Output json.RawMessage `json:"output"`
}

type openAIResponsesToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters"`
	Strict      *bool           `json:"strict,omitempty"`
}

type openAIResponsesTool struct {
	Type     string                 `json:"type"`
	Function openAIResponsesToolDef `json:"function"`
}

type openAIJSONSchemaFormat struct {
	Name   string          `json:"name"`
	Schema json.RawMessage `json:"schema"`
	Strict *bool           `json:"strict,omitempty"`
}

type openAIResponseFormat struct {
	Type       string                  `json:"type"`
	JSONSchema *openAIJSONSchemaFormat `json:"json_schema,omitempty"`
}

type openAIResponsesChatReq struct {
	Model             string                `json:"model"`
	Messages          []openAIChatMsg       `json:"messages"`
	Stream            bool                  `json:"stream,omitempty"`
	StreamOptions     *openAIChatStreamOpts `json:"stream_options,omitempty"`
	MaxTokens         *uint64               `json:"max_tokens,omitempty"`
	Temperature       *float64              `json:"temperature,omitempty"`
	TopP              *float64              `json:"top_p,omitempty"`
	ParallelToolCalls *bool                 `json:"parallel_tool_calls,omitempty"`
	Tools             []openAIResponsesTool `json:"tools,omitempty"`
	ToolChoice        any                   `json:"tool_choice,omitempty"`
	ResponseFormat    *openAIResponseFormat `json:"response_format,omitempty"`
	ReasoningEffort   string                `json:"reasoning_effort,omitempty"`
}

var responseFormatJSONObject = &openAIResponseFormat{Type: "json_object"}

// hostToolTypes are Responses tool types the gateway cannot emulate over a
// chat backend. Silently dropping them would return a plausible answer with
// no evidence the tool never ran, so they are rejected by name.
var hostToolTypes = map[string]bool{
	"web_search":            true,
	"web_search_preview":    true,
	"file_search":           true,
	"code_interpreter":      true,
	"computer_use":          true,
	"computer_use_preview":  true,
	"mcp":                   true,
	"image_generation":      true,
	"local_shell":           true,
	"code_interpreter_call": true,
}

// responsesUnsupported returns a client-facing error when the request asks for
// something chat completions cannot honour.
//
// The asymmetry is deliberate. `store` defaults to true in the official SDKs,
// so rejecting it would fail every ordinary call — and ignoring it costs
// nothing, because the gateway never stored the response to begin with. But
// previous_response_id and conversation mean the client is *depending* on
// continuation: answering them statelessly returns a confident reply that
// silently lost the transcript. That must be an error naming the field.
func responsesUnsupported(req *responsesRequest) error {
	if !isJSONNullOrEmpty(req.PreviousResponseID) {
		return errors.New("previous_response_id is not supported: the gateway keeps no response state; send the full conversation in input")
	}
	if !isJSONNullOrEmpty(req.Conversation) {
		return errors.New("conversation is not supported: the gateway keeps no response state; send the full conversation in input")
	}
	if req.N != nil && *req.N > 1 {
		return errors.New("n is not supported: the Responses API returns a single generation; make separate requests for multiple candidates")
	}
	for _, tool := range req.Tools {
		if hostToolTypes[tool.Type] {
			return fmt.Errorf("tool %q requires a backend that serves the Responses API natively; it cannot be emulated over chat completions", tool.Type)
		}
	}
	return nil
}

// responsesToOpenAI converts a Responses request body into a typed
// chat-completions request struct plus the parsed request (for accounting).
func responsesToOpenAI(raw []byte) (openAIResponsesChatReq, *responsesRequest, error) {
	var req responsesRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return openAIResponsesChatReq{}, nil, errors.New("invalid request JSON")
	}
	if err := responsesUnsupported(&req); err != nil {
		return openAIResponsesChatReq{}, nil, err
	}
	messages, hasUser, err := responsesMessages(&req)
	if err != nil {
		return openAIResponsesChatReq{}, nil, err
	}
	// Instructions alone are not a conversation: require at least one
	// non-system turn, or the upstream has nothing to answer.
	if !hasUser {
		return openAIResponsesChatReq{}, nil, errors.New("input is required")
	}
	// The agent-facing id is carried here and rewritten to the upstream
	// id by remapBody once a route is selected.
	body := openAIResponsesChatReq{
		Model:             req.Model,
		Messages:          messages,
		MaxTokens:         req.MaxOutput,
		Temperature:       req.Temperature,
		TopP:              req.TopP,
		ParallelToolCalls: req.Parallel,
	}
	if req.Stream {
		body.Stream = true
		// Required for the terminal usage chunk that becomes response.completed.
		body.StreamOptions = streamOptsIncludeUsage
	}
	if len(req.Tools) > 0 {
		if tools := responsesTools(&req); len(tools) > 0 {
			body.Tools = tools
			if choice, ok, err := responsesToolChoice(req.ToolChoice); err != nil {
				return openAIResponsesChatReq{}, nil, err
			} else if ok {
				body.ToolChoice = choice
			}
		}
	}
	format, err := responsesBuildFormat(req.Text)
	if err != nil {
		return openAIResponsesChatReq{}, nil, err
	}
	body.ResponseFormat = format
	if req.Reasoning != nil && req.Reasoning.Effort != "" {
		// remapBody drops this on backends that reject it.
		body.ReasoningEffort = req.Reasoning.Effort
	}
	return body, &req, nil
}

// responsesMessages builds the chat message array from instructions plus the
// input, which may be a bare string or an array of typed items.
func responsesMessages(req *responsesRequest) ([]openAIChatMsg, bool, error) {
	instText, hasInst, err := responsesInstructions(req.Instructions)
	if err != nil {
		return nil, false, err
	}
	fb := firstJSONByte(req.Input)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(req.Input)) {
		if hasInst {
			return []openAIChatMsg{{Role: "system", Content: instText}}, false, nil
		}
		return nil, false, nil
	}
	// A bare string is the common shorthand: input: "hello".
	if fb == '"' {
		if inputText, ok := unmarshalJSONString(req.Input); ok {
			messages := make([]openAIChatMsg, 0, 2)
			if hasInst {
				messages = append(messages, openAIChatMsg{Role: "system", Content: instText})
			}
			hasUser := false
			if inputText != "" {
				messages = append(messages, openAIChatMsg{Role: "user", Content: inputText})
				hasUser = true
			}
			return messages, hasUser, nil
		}
	}
	if fb != '[' {
		return nil, false, errors.New("input must be a string or an array of items")
	}
	var items []responsesInputItem
	if err := json.Unmarshal(req.Input, &items); err != nil {
		return nil, false, errors.New("input must be a string or an array of items")
	}
	extra := 0
	if hasInst {
		extra = 1
	}
	messages := make([]openAIChatMsg, 0, len(items)+extra)
	if hasInst {
		messages = append(messages, openAIChatMsg{Role: "system", Content: instText})
	}
	hasUser := false
	for _, item := range items {
		prevLen := len(messages)
		messages, err = appendResponsesItem(messages, item)
		if err != nil {
			return nil, false, err
		}
		if !hasUser {
			for i := prevLen; i < len(messages); i++ {
				if messages[i].Role != "system" {
					hasUser = true
					break
				}
			}
		}
	}
	return messages, hasUser, nil
}

func jsonStringOrRawObject(raw json.RawMessage) string {
	fb := firstJSONByte(raw)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(raw)) {
		return "{}"
	}
	if fb == '"' {
		if s, ok := unmarshalJSONString(raw); ok {
			return s
		}
	}
	return string(raw)
}

// appendResponsesItem converts one input item into zero or more chat messages
// appended onto dst.
func appendResponsesItem(dst []openAIChatMsg, item responsesInputItem) ([]openAIChatMsg, error) {
	switch item.Type {
	case "", "message":
		role := item.Role
		switch role {
		case "":
			role = "user"
		case "developer":
			// OpenAI's newer name for system; backends reject "developer".
			role = "system"
		case "user", "assistant", "system":
		default:
			return nil, fmt.Errorf("unsupported input message role %q", role)
		}
		content, err := responsesContent(item.Content)
		if err != nil {
			return nil, err
		}
		return append(dst, openAIChatMsg{Role: role, Content: content}), nil
	case "function_call":
		// An assistant turn that called a tool. arguments may be a JSON
		// string or a raw object; chat wants the string form.
		args := jsonStringOrRawObject(item.Arguments)
		return append(dst, openAIChatMsg{
			Role:    "assistant",
			Content: nil,
			ToolCalls: []openAIChatToolCall{{
				ID:       item.CallID,
				Type:     "function",
				Function: openAIChatToolFn{Name: item.Name, Arguments: args},
			}},
		}), nil
	case "function_call_output":
		return append(dst, openAIChatMsg{
			Role:       "tool",
			ToolCallID: item.CallID,
			Content:    jsonStringOrRawObject(item.Output),
		}), nil
	case "reasoning":
		// Reasoning items are echoed back when a client replays its own
		// transcript. Chat has no equivalent slot; the content is already
		// represented by the surrounding messages.
		return dst, nil
	default:
		return nil, fmt.Errorf("unsupported input item type %q", item.Type)
	}
}

type responsesContentPart struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL string `json:"image_url"`
	FileID   string `json:"file_id"`
	FileData string `json:"file_data"`
	Filename string `json:"filename"`
	Detail   string `json:"detail"`
}

// responsesContent turns a Responses content value (string or part array) into
// a chat content value: a plain string when text-only, a part array when any
// image or file part is present.
func responsesContent(raw json.RawMessage) (any, error) {
	fb := firstJSONByte(raw)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(raw)) {
		return "", nil
	}
	if fb == '"' {
		if text, ok := unmarshalJSONString(raw); ok {
			return text, nil
		}
	}
	if fb != '[' {
		return nil, errors.New("input message content must be a string or an array of parts")
	}
	var parts []responsesContentPart
	if err := json.Unmarshal(raw, &parts); err != nil {
		return nil, errors.New("input message content must be a string or an array of parts")
	}
	var chatParts []any
	hasMedia := false
	var joined textAccumulator
	ensureMedia := func(beforeIdx int) {
		if hasMedia {
			return
		}
		hasMedia = true
		chatParts = make([]any, 0, len(parts))
		for j := range beforeIdx {
			chatParts = append(chatParts, openAITextPart{Type: "text", Text: parts[j].Text})
		}
	}
	for i, part := range parts {
		switch part.Type {
		case "", "input_text", "text", "output_text", "refusal":
			if hasMedia {
				chatParts = append(chatParts, openAITextPart{Type: "text", Text: part.Text})
			} else {
				joined.add(part.Text)
			}
		case "input_image":
			ensureMedia(i)
			chatParts = append(chatParts, openAIImagePart{
				Type:     "image_url",
				ImageURL: openAIImageURL{URL: part.ImageURL, Detail: part.Detail},
			})
		case "input_file":
			ensureMedia(i)
			fileData := part.FileData
			if fileData == "" {
				fileData = strings.TrimPrefix(part.FileID, "data:application/octet-stream;base64,")
			}
			chatParts = append(chatParts, openAIFilePart{
				Type:   "file",
				File:   openAIFileData{FileData: fileData, Filename: part.Filename},
				FileID: part.FileID,
			})
		default:
			return nil, fmt.Errorf("unsupported content part type %q", part.Type)
		}
	}
	if !hasMedia {
		// Preserve the plain-string form so backends that only accept a
		// string content (most of them) see what they expect.
		return joined.string(), nil
	}
	return chatParts, nil
}

// responsesInstructions accepts the Responses "instructions" field, which is a
// string in practice but can arrive as a content-part array.
func responsesInstructions(raw json.RawMessage) (string, bool, error) {
	fb := firstJSONByte(raw)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(raw)) {
		return "", false, nil
	}
	if fb == '"' {
		if text, ok := unmarshalJSONString(raw); ok {
			if text == "" {
				return "", false, nil
			}
			return text, true, nil
		}
	}
	content, err := responsesContent(raw)
	if err != nil {
		return "", false, err
	}
	if s, ok := content.(string); ok {
		if s == "" {
			return "", false, nil
		}
		return s, true, nil
	}
	return "", false, errors.New("instructions must be a string or text parts")
}

// responsesTools converts internally-tagged Responses function tools to chat's
// externally-tagged form.
func responsesTools(req *responsesRequest) []openAIResponsesTool {
	out := make([]openAIResponsesTool, 0, len(req.Tools))
	for _, tool := range req.Tools {
		if tool.Type != "" && tool.Type != "function" {
			// Hosted tools were rejected earlier; anything else unknown
			// would be silently ignored by an upstream, so skip it here.
			continue
		}
		if tool.Name == "" {
			continue
		}
		params := tool.Parameters
		if isJSONNullOrEmpty(params) {
			params = defaultResponsesSchema
		}
		out = append(out, openAIResponsesTool{
			Type: "function",
			Function: openAIResponsesToolDef{
				Name:        tool.Name,
				Description: tool.Description,
				Parameters:  params,
				Strict:      tool.Strict,
			},
		})
	}
	return out
}

// responsesToolChoice maps the Responses tool_choice vocabulary. "required"
// and "auto"/"none" are shared; a named function nests under "function".
func responsesToolChoice(raw json.RawMessage) (any, bool, error) {
	fb := firstJSONByte(raw)
	if fb == 0 || (fb == 'n' && isJSONNullOrEmpty(raw)) {
		return nil, false, nil
	}
	if fb == '"' {
		if mode, ok := unmarshalJSONString(raw); ok {
			return mode, true, nil
		}
	}
	var named struct {
		Type string `json:"type"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &named); err != nil {
		return nil, false, errors.New("invalid tool_choice")
	}
	if named.Type != "function" || named.Name == "" {
		return nil, false, fmt.Errorf("unsupported tool_choice type %q", named.Type)
	}
	return openAIToolChoiceNamed{
		Type:     "function",
		Function: openAIToolChoiceFn{Name: named.Name},
	}, true, nil
}

// responsesBuildFormat moves Structured Outputs from text.format to
// response_format, flattening the extra json_schema level.
func responsesBuildFormat(text *responsesText) (*openAIResponseFormat, error) {
	if text == nil || text.Format == nil {
		return nil, nil
	}
	f := text.Format
	switch f.Type {
	case "", "text":
		return nil, nil // the default; no response_format needed
	case "json_object":
		return responseFormatJSONObject, nil
	case "json_schema":
		if isJSONNullOrEmpty(f.Schema) {
			return nil, errors.New("text.format of type json_schema requires a schema")
		}
		name := f.Name
		if name == "" {
			name = "response"
		}
		return &openAIResponseFormat{
			Type:       "json_schema",
			JSONSchema: &openAIJSONSchemaFormat{Name: name, Schema: f.Schema, Strict: f.Strict},
		}, nil
	default:
		return nil, fmt.Errorf("unsupported text.format type %q", f.Type)
	}
}

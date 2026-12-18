package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

const (
	pathGetTermsOfServiceVersion = "/assistant.mobile.robin.RobinService/GetTermsOfServiceVersion"
	pathAcceptTermsOfService     = "/assistant.mobile.robin.RobinService/AcceptTermsOfService"
)

type tosData struct {
	Title            string `json:"title,omitempty"`
	ShortFormTosText string `json:"shortFormTosText,omitempty"`
	RobinPrivacyURL  string `json:"privacyUrl,omitempty"`
}

type tosVersionResult struct {
	TosVersion   int32   `json:"tosVersion"`
	TosVersionNo int32   `json:"tosVersionNo"`
	Data         tosData `json:"data"`
}

func (r *tosVersionResult) effectiveVersionNo() int32 {
	if r == nil {
		return 0
	}
	if r.TosVersionNo > 0 {
		return r.TosVersionNo
	}
	return r.TosVersion
}

type acceptTermsResult struct {
	Accepted        bool   `json:"accepted"`
	AlreadyAccepted bool   `json:"alreadyAccepted"`
	VersionNo       int32  `json:"versionNo"`
	Title           string `json:"title,omitempty"`
	PrivacyURL      string `json:"privacyUrl,omitempty"`
}

func isTermsOfServiceRequiredError(err error) bool {
	if err == nil {
		return false
	}
	return isTermsOfServiceRequiredMessage(err.Error())
}

func isTermsOfServiceRequiredMessage(msg string) bool {
	low := strings.ToLower(strings.TrimSpace(msg))
	if low == "" {
		return false
	}
	if strings.Contains(low, "accept our terms of service") ||
		strings.Contains(low, "before proceeding, please accept") {
		return true
	}
	return strings.Contains(low, "terms of service") &&
		(strings.Contains(low, "status=9") || strings.Contains(low, "failed_precondition"))
}

func encodeProtoTimestamp(t time.Time) []byte {
	utc := t.UTC()
	b := proto.NewBuilder()
	b.AppendInt64(1, utc.Unix())
	b.AppendInt32(2, int32(utc.Nanosecond()))
	return b.Bytes()
}

func encodeGetTermsOfServiceVersionRequest(languageCode string, metadata []byte) []byte {
	lang := strings.TrimSpace(languageCode)
	if lang == "" {
		lang = "en-US"
	}
	b := proto.NewBuilder()
	b.AppendString(1, lang)
	if len(metadata) > 0 {
		b.AppendMessage(2, metadata)
	}
	return b.Bytes()
}

func decodeGetTermsOfServiceVersionResponse(data []byte) (*tosVersionResult, error) {
	fields, err := proto.ParseFields(data)
	if err != nil {
		return nil, fmt.Errorf("parse GetTermsOfServiceVersionResponse: %w", err)
	}
	res := &tosVersionResult{}
	for _, f := range fields {
		switch f.Num {
		case 1:
			if f.WireType == proto.WireVarint {
				res.TosVersion = int32(f.Varint)
			}
		case 2:
			if f.WireType == proto.WireVarint {
				res.TosVersionNo = int32(f.Varint)
			}
		case 3:
			if f.WireType == proto.WireBytes {
				res.Data = decodeTosData(f.Bytes)
			}
		}
	}
	return res, nil
}

func decodeTosData(data []byte) tosData {
	fields, err := proto.ParseFields(data)
	if err != nil {
		return tosData{}
	}
	var out tosData
	for _, f := range fields {
		if f.WireType != proto.WireBytes {
			continue
		}
		switch f.Num {
		case 1:
			out.Title = strings.TrimSpace(string(f.Bytes))
		case 4:
			out.ShortFormTosText = strings.TrimSpace(string(f.Bytes))
		case 5:
			out.RobinPrivacyURL = strings.TrimSpace(string(f.Bytes))
		}
	}
	return out
}

func encodeAcceptTermsOfServiceRequest(tosVersion, tosVersionNo int32, languageCode string, metadata []byte, consentAt time.Time) []byte {
	lang := strings.TrimSpace(languageCode)
	if lang == "" {
		lang = "en-US"
	}
	if consentAt.IsZero() {
		consentAt = time.Now().UTC()
	}
	b := proto.NewBuilder()
	if tosVersion > 0 {
		b.AppendInt32(1, tosVersion)
	}
	b.AppendString(2, lang)
	b.AppendInt32(5, proto.ClientTypeMacOS)
	if tosVersionNo > 0 {
		b.AppendInt32(6, tosVersionNo)
	} else if tosVersion > 0 {
		b.AppendInt32(6, tosVersion)
	}
	if len(metadata) > 0 {
		b.AppendMessage(7, metadata)
	}
	b.AppendMessage(10, encodeProtoTimestamp(consentAt))
	return b.Bytes()
}

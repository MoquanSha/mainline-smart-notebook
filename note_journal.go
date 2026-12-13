package main

import (
	"fmt"
	"regexp"
	"strings"
)

var journalSpace = regexp.MustCompile("[\\t ]+\\n")
var extraNewlines = regexp.MustCompile("\\n{3,}")

func journalText(s string) string {
	s = strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(clean(s, 20000))
	return extraNewlines.ReplaceAllString(journalSpace.ReplaceAllString(s, "\n"), "\n\n")
}

var titlePrefix = []*regexp.Regexp{
	regexp.MustCompile("(?i)^```(?:text|markdown|md)?\\s*"), regexp.MustCompile(`^\s*(?:标题|新标题|检索标题)\s*[：:]\s*`),
	regexp.MustCompile(`^\s*[#>*+\-•]+\s*`), regexp.MustCompile(`^\s*\d+[.、)]\s*`),
}

func titleCandidate(s string) string {
	s = clean(s, 500)
	s = titlePrefix[0].ReplaceAllString(s, "")
	s = strings.TrimSuffix(strings.TrimSpace(s), "```")
	s = strings.SplitN(s, "\n", 2)[0]
	for _, p := range titlePrefix[1:] {
		s = p.ReplaceAllString(s, "")
	}
	s = strings.Trim(strings.TrimSpace(s), "“”\"'「」『』")
	return strings.TrimSpace(strings.TrimRight(white.ReplaceAllString(s, " "), "。！？!?；;，,：:、 "))
}

var titleSignal = regexp.MustCompile(`\d|[A-Za-z]{2,}|喜欢|感兴趣|结论|发现|决定|问题|原因|方案|学校|论文|申请|实验|模型|礼物|清单|旅行|工作|学习|女朋友|老师`)
var genericStart = regexp.MustCompile(`^(?:这|那|这个|那个|一些|有个|有一个|一件|以后|今天|刚刚)?(?:事情|东西|内容|想法|记录|笔记|随手记|灵光一现)(?:$|[，,。\s])`)
var hesitantStart = regexp.MustCompile(`^(?:我(?:觉得|感觉|认为|想说|想要|希望)|就是|然后|嗯|其实|比如说)`)
var spokenStart = regexp.MustCompile(`^(?:我(?:先)?(?:记录|记|写)(?:一下|下来)?|我(?:觉得|感觉|认为|想说)|就是|然后|嗯|其实|比如说|关于)\s*[，,:：]?\s*`)
var codeFence = regexp.MustCompile("(?s)```.*?```")
var journalPhrases = regexp.MustCompile(`[^\n。！？!?；;]*[。！？!?；;]|[^\n。！？!?；;]+`)

func titleScore(s string) int {
	s = titleCandidate(s)
	if s == "" {
		return -100
	}
	l := textLength(s)
	score := min(36, l)
	if l >= 8 && l <= 32 {
		score += 18
	}
	if titleSignal.MatchString(s) {
		score += 16
	}
	if genericStart.MatchString(s) {
		score -= 28
	}
	if hesitantStart.MatchString(s) {
		score -= 12
	}
	if l > 52 {
		score -= 10
	}
	return score
}
func shortenTitle(s string) string {
	if textLength(s) > 36 {
		return strings.TrimRight(truncate(s, 35), "，,：: ") + "…"
	}
	return s
}
func inferTitle(c row) string {
	sources := []string{first(c["organizedContent"]), first(c["content"]), first(c["organizationSummary"])}
	for _, a := range rows(c["annotations"]) {
		sources = append(sources, first(a["content"]), first(a["rawContent"]))
	}
	best, score := "", -101
	for _, s := range sources {
		for _, part := range journalPhrases.FindAllString(codeFence.ReplaceAllString(journalText(s), " "), -1) {
			title := strings.TrimSpace(spokenStart.ReplaceAllString(titleCandidate(part), ""))
			v := titleScore(title)
			if title != "" && v > score {
				best = title
				score = v
			}
		}
	}
	return shortenTitle(first(best, titleCandidate(first(c["content"])), "未命名灵光"))
}

var checkPrefix = regexp.MustCompile(`^(?:(?:[-*•]\s*)?\[[ xX]\]\s*|\d+[.、)]\s*)`)
var groceries = regexp.MustCompile(`(?:购物清单|采购清单|买菜清单|要买|需要买)\s*[：:]?\s*([^。！？!?]+)`)
var grocerySep = regexp.MustCompile(`[、，,；;\n]`)
var conjunction = regexp.MustCompile(`^(?:还有|以及|和)\s*`)

func checklist(s, id string) []row {
	items := []row{}
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		if !checkPrefix.MatchString(l) {
			continue
		}
		v := clean(checkPrefix.ReplaceAllString(l, ""), 120)
		if v != "" {
			items = append(items, row{"text": v, "checked": strings.Contains(strings.ToLower(l), "[x]")})
		}
	}
	if len(items) < 2 && textLength(s) <= 500 {
		if m := groceries.FindStringSubmatch(s); m != nil {
			list := []row{}
			for _, v := range grocerySep.Split(m[1], -1) {
				v = clean(conjunction.ReplaceAllString(v, ""), 80)
				if v != "" && textLength(v) <= 40 {
					list = append(list, row{"text": v, "checked": false})
				}
			}
			if len(list) >= 2 && len(list) <= 30 {
				items = list
			}
		}
	}
	items = items[:min(40, len(items))]
	for i, it := range items {
		it["id"] = fmt.Sprintf("%s-check-%d", first(id, "capture"), i+1)
	}
	return items
}
func initializeJournal(c row) {
	s := journalText(first(c["content"]))
	c["organizedContent"] = s
	c["organizationStatus"] = "original"
	c["checklistItems"] = checklist(s, rowID(c))
	c["journalTitle"] = inferTitle(c)
	c["journalTitleSource"] = "rules"
	c["annotations"] = []row{}
	for _, k := range strings.Fields("organizationSummary journalTitleUpdatedAt favoritedAt hiddenAt trashedAt purgeAt trashOrigin") {
		c[k] = ""
	}
}

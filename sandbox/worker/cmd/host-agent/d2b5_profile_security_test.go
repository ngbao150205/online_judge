package main

import "testing"

func TestD2B5SourceRelativePathForLanguageFailClosed(t *testing.T) {
	if got, err := sourceRelativePathForLanguage("cpp"); err != nil || got != "main.cpp" {
		t.Fatalf("cpp: got (%q, %v); want (main.cpp, nil)", got, err)
	}
	if got, err := sourceRelativePathForLanguage("python"); err != nil || got != "main.py" {
		t.Fatalf("python: got (%q, %v); want (main.py, nil)", got, err)
	}
	if got, err := sourceRelativePathForLanguage("c"); err != nil || got != "main.c" {
		t.Fatalf("c: got (%q, %v); want (main.c, nil)", got, err)
	}
	for _, lang := range []string{"js", "ts", "JavaScript", "TypeScript", " javascript ", "", "../cpp", "cpp/main.cpp"} {
		if got, err := sourceRelativePathForLanguage(lang); err == nil {
			t.Fatalf("language %q: got %q; want fail-closed error", lang, got)
		}
	}
}

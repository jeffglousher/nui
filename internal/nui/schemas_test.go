package nui

import (
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/nats-nui/nui/internal/schemas/cddlschema"
	"github.com/nats-nui/nui/pkg/logging"
	"github.com/stretchr/testify/require"
)

func TestCddlFileRoutes(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(dir, "nested"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "nested.cddl"), []byte("parent = bool"), 0644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "nested", "content.cddl"), []byte("child = uint"), 0644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "nested", "item.cddl"), []byte("\uFEFFitem = [* uint]"), 0644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "v1+v2.cddl"), []byte("plus = bool"), 0644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "v1 v2.cddl"), []byte("space = int"), 0644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "bad.cddl"), []byte{0xff}, 0644))
	repo, err := cddlschema.NewFileSystemCddlRepo(dir, nil)
	require.NoError(t, err)
	app := NewServer("", &Nui{CddlRepo: repo}, &logging.NullLogger{}, false)

	for _, tc := range []struct {
		path   string
		status int
		body   string
		raw    bool
	}{
		{"/api/cddl", 200, "invalid UTF-8", false},
		{"/api/cddl/nested/item", 200, "nested/item.cddl", false},
		{"/api/cddl/nested/content", 200, "nested/content.cddl", false},
		{"/api/cddl/nested?format=raw", 200, "parent = bool", true},
		{"/api/cddl/nested%2Fcontent?format=raw", 200, "child = uint", true},
		{"/api/cddl/nested/item/content?format=json", 404, "schema not found", false},
		{"/api/cddl/nested%2Fitem/content", 200, "item = [* uint]", true},
		{"/API/CDDL/v1+v2", 200, "v1+v2.cddl", false},
		{"/api/cddl/v1%2Bv2?format=raw", 200, "plus = bool", true},
		{"/api/cddl/v1%20v2/CONTENT/", 200, "space = int", true},
		{"/api/cddl/bad", 422, "invalid UTF-8", false},
		{"/api/cddl/bad/content", 422, "invalid UTF-8", false},
		{"/api/cddl/missing", 404, "schema not found", false},
	} {
		t.Run("GET "+tc.path, func(t *testing.T) {
			res, err := app.Test(httptest.NewRequest("GET", tc.path, nil))
			require.NoError(t, err)
			defer res.Body.Close()
			body, err := io.ReadAll(res.Body)
			require.NoError(t, err)
			require.Equal(t, tc.status, res.StatusCode)
			if tc.raw {
				require.Equal(t, "text/plain; charset=utf-8", res.Header.Get("Content-Type"))
				require.Equal(t, tc.body, string(body))
			} else {
				require.Contains(t, string(body), tc.body)
			}
			require.NotContains(t, string(body), dir)
		})
	}
}

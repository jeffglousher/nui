package nui

import (
	"errors"
	"path"
	"path/filepath"
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/nats-nui/nui/internal/schemas/cddlschema"
	"github.com/nats-nui/nui/internal/schemas/protoschema"
)

// HandleIndexCddlSchemas returns all CDDL schemas
func (a *App) HandleIndexCddlSchemas(c *fiber.Ctx) error {
	schemas, err := a.nui.CddlRepo.All()
	if err != nil {
		a.l.Error("cannot list cddl schemas", "error", err)
		return c.Status(500).JSON(fiber.Map{"error": "Could not read the CDDL directory. Check server permissions and refresh."})
	}

	result := make([]*cddlschema.CddlSchema, 0, len(schemas))
	for _, schema := range schemas {
		result = append(result, schema)
	}

	// the count answers the first question asked of an empty schema dropdown
	a.l.Debug("served cddl schema list", "count", len(result))
	return c.JSON(result)
}

func cddlReadError(c *fiber.Ctx, err error) error {
	switch {
	case errors.Is(err, cddlschema.ErrNotFound):
		return c.Status(404).JSON(fiber.Map{"error": err.Error()})
	case errors.Is(err, cddlschema.ErrInvalidUTF8):
		return c.Status(422).JSON(fiber.Map{"error": err.Error()})
	default:
		return c.Status(500).JSON(fiber.Map{"error": "Could not read the file. Check server permissions and refresh."})
	}
}

// HandleGetCddlSchema serves metadata or a raw download for a relative schema ID.
func (a *App) HandleGetCddlSchema(c *fiber.Ctx) error {
	// Fiber already matched the prefix case-insensitively. Read the URI to preserve literal '+'.
	urlPath := strings.TrimRight(string(c.Request().URI().Path()), "/")
	if len(urlPath) <= len(cddlFilePrefix) {
		return cddlReadError(c, cddlschema.ErrNotFound)
	}
	id := urlPath[len(cddlFilePrefix):]
	format := c.Query("format")
	schema, err := a.nui.CddlRepo.GetById(id)
	// Support legacy download links only when no file owns the full ID.
	parent, leaf := path.Split(id)
	if format == "" && errors.Is(err, cddlschema.ErrNotFound) && parent != "" && strings.EqualFold(leaf, "content") {
		schema, err = a.nui.CddlRepo.GetById(strings.TrimSuffix(parent, "/"))
		format = "raw"
	}
	if err != nil {
		return cddlReadError(c, err)
	}

	a.l.Debug("served cddl schema", "id", schema.ID, "name", schema.Name)
	if format != "raw" {
		return c.JSON(schema)
	}

	c.Set("Content-Type", "text/plain; charset=utf-8")
	// name may be a relative path; only the leaf belongs in the header, and a
	// quote or newline in it would break the disposition line
	filename := strings.NewReplacer(`"`, "", "\n", "", "\r", "").Replace(filepath.Base(schema.Name))
	if filename == "" || filename == "." {
		filename = "schema.cddl"
	}
	c.Set("Content-Disposition", `attachment; filename="`+filename+`"`)
	return c.SendString(schema.Content)
}

// HandleIndexProtoSchemas returns all protobuf schemas
func (a *App) HandleIndexProtoSchemas(c *fiber.Ctx) error {
	schemas, err := a.nui.ProtoRepo.All()
	if err != nil {
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}

	// Convert map to slice for JSON response
	result := make([]*protoschema.ProtoSchema, 0, len(schemas))
	for _, schema := range schemas {
		result = append(result, schema)
	}

	return c.JSON(result)
}

// HandleGetProtoSchema returns a specific protobuf schema
func (a *App) HandleGetProtoSchema(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return c.Status(400).JSON(fiber.Map{"error": "schema ID is required"})
	}

	schema, err := a.nui.ProtoRepo.GetById(id)
	if err != nil {
		return c.Status(404).JSON(fiber.Map{"error": err.Error()})
	}

	return c.JSON(schema)
}

// HandleServeProtoContent serves the raw protobuf schema content
func (a *App) HandleServeProtoContent(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return c.Status(400).JSON(fiber.Map{"error": "schema ID is required"})
	}

	schema, err := a.nui.ProtoRepo.GetById(id)
	if err != nil {
		return c.Status(404).JSON(fiber.Map{"error": err.Error()})
	}

	c.Set("Content-Type", "application/x-protobuf")
	c.Set("Content-Disposition", "attachment; filename=\""+schema.Name+"\"")
	return c.SendString(schema.Content)
}

// /api/mail-label.js
// Creates an Endicia (SERA) return label via /api/create-label,
// builds a combined PDF (instructions + return message + label),
// and mails it via Lob as a Letter using address_placement=insert_blank_page.

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import fs from "fs";
import path from "path";

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
}

function unauthorized(res) {
  res.statusCode = 401;
  res.setHeader("WWW-Authenticate", 'Basic realm="Return Label Mailer"');
  res.end("Unauthorized");
}

function parseBasicAuth(req) {
  const header = req.headers.authorization || req.headers.Authorization;
  if (!header || !header.toString().startsWith("Basic ")) return null;

  try {
    const decoded = Buffer.from(
      header.toString().replace("Basic ", ""),
      "base64"
    ).toString("utf8");

    const idx = decoded.indexOf(":");
    if (idx === -1) return null;

    return {
      user: decoded.slice(0, idx),
      pass: decoded.slice(idx + 1),
    };
  } catch {
    return null;
  }
}

function getBaseUrl(req) {
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers.host;
  return `${proto}://${host}`;
}

function requireField(body, key) {
  const v = body?.[key];

  if (v === undefined || v === null) return null;

  const s = String(v).trim();

  if (!s) return null;

  return s;
}

function normalizeWeightOz(body) {
  const oz = Number(body?.weightOz);

  if (Number.isFinite(oz) && oz > 0) {
    return oz;
  }

  const lbs = Number(body?.weightLbs);

  if (Number.isFinite(lbs) && lbs > 0) {
    return lbs * 16;
  }

  return null;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function getLobErrorMessage(
  lobJson,
  fallback = "Lob letter creation failed"
) {
  if (!lobJson) return fallback;

  if (
    typeof lobJson === "string" &&
    lobJson.trim()
  ) {
    return lobJson;
  }

  return (
    lobJson?.error?.message ||
    lobJson?.message ||
    lobJson?.error_message ||
    lobJson?.error ||
    fallback
  );
}

/**
 * Wrap text so it fits within the specified width.
 */
function wrapText(
  text,
  font,
  fontSize,
  maxWidth
) {
  const words = text.split(" ");
  const lines = [];

  let currentLine = "";

  for (const word of words) {
    const testLine = currentLine
      ? `${currentLine} ${word}`
      : word;

    const testWidth =
      font.widthOfTextAtSize(
        testLine,
        fontSize
      );

    if (
      testWidth > maxWidth &&
      currentLine
    ) {
      lines.push(currentLine);
      currentLine = word;
    } else {
      currentLine = testLine;
    }
  }

  if (currentLine) {
    lines.push(currentLine);
  }

  return lines;
}

/**
 * Build PDF:
 *
 * - Includes power-off-instructions.pdf (all pages) if present
 * - Appends a letter-sized page
 * - Prints return/account information in the TOP HALF
 * - Prints the USPS return label in the BOTTOM HALF
 * - Keeps the USPS barcode below the typical fold area
 */
async function buildInstructionsPlusLabelPdf({
  labelBase64,
}) {
  const labelBytes = Buffer.from(
    labelBase64,
    "base64"
  );

  const out = await PDFDocument.create();

  /*
   * ---------------------------------------------------------
   * EXISTING POWER-OFF INSTRUCTIONS
   * ---------------------------------------------------------
   */

  const instructionsPath = path.join(
    process.cwd(),
    "power-off-instructions.pdf"
  );

  if (fs.existsSync(instructionsPath)) {
    const instrBytes =
      fs.readFileSync(instructionsPath);

    const instrPdf =
      await PDFDocument.load(instrBytes);

    const pages =
      await out.copyPages(
        instrPdf,
        instrPdf.getPageIndices()
      );

    pages.forEach((p) => {
      out.addPage(p);
    });
  }

  /*
   * ---------------------------------------------------------
   * CREATE RETURN LABEL PAGE
   * ---------------------------------------------------------
   */

  const LETTER_W = 612; // 8.5" x 72
  const LETTER_H = 792; // 11" x 72

  const page = out.addPage([
    LETTER_W,
    LETTER_H,
  ]);

  /*
   * ---------------------------------------------------------
   * TOP HALF - RETURN / ACCOUNT MESSAGE
   * ---------------------------------------------------------
   */

  const font = await out.embedFont(
    StandardFonts.Helvetica
  );

  const boldFont = await out.embedFont(
    StandardFonts.HelveticaBold
  );

  const leftMargin = 54;
  const rightMargin = 54;

  const availableWidth =
    LETTER_W -
    leftMargin -
    rightMargin;

  /*
   * Heading
   */
  page.drawText("Return Information", {
    x: leftMargin,
    y: 710,
    size: 16,
    font: boldFont,
    color: rgb(0, 0, 0),
  });

  /*
   * Requested customer message
   */
  const returnMessage =
    "Once your device has been returned, your account will be cancelled and any applicable refund or credit will be processed. No further action is required.";

  const messageFontSize = 12;
  const lineHeight = 18;

  const messageLines = wrapText(
    returnMessage,
    font,
    messageFontSize,
    availableWidth
  );

  let messageY = 678;

  for (const line of messageLines) {
    page.drawText(line, {
      x: leftMargin,
      y: messageY,
      size: messageFontSize,
      font,
      color: rgb(0, 0, 0),
    });

    messageY -= lineHeight;
  }

  /*
   * ---------------------------------------------------------
   * BOTTOM HALF - USPS RETURN LABEL
   * ---------------------------------------------------------
   */

  const [embeddedLabel] =
    await out.embedPdf(
      labelBytes,
      [0]
    );

  /*
   * True 4x6 target size in PDF points
   */
  const targetW = 288; // 4"
  const targetH = 432; // 6"

  /*
   * Fit label while preserving aspect ratio
   */
  let scale = Math.min(
    targetW / embeddedLabel.width,
    targetH / embeddedLabel.height
  );

  let drawW =
    embeddedLabel.width * scale;

  let drawH =
    embeddedLabel.height * scale;

  /*
   * Keep label below the center/fold area
   */
  const marginBottom = 24;

  const safeTop =
    LETTER_H / 2 - 18;

  const maxAllowedH =
    safeTop - marginBottom;

  /*
   * If the label is too tall,
   * shrink it proportionally.
   */
  if (drawH > maxAllowedH) {
    const extraScale =
      maxAllowedH / drawH;

    scale =
      scale * extraScale;

    drawW =
      embeddedLabel.width * scale;

    drawH =
      embeddedLabel.height * scale;
  }

  /*
   * Center label horizontally
   */
  const x =
    (LETTER_W - drawW) / 2;

  const y = marginBottom;

  page.drawPage(
    embeddedLabel,
    {
      x,
      y,
      xScale: scale,
      yScale: scale,
    }
  );

  return Buffer.from(
    await out.save()
  );
}

/*
 * =========================================================
 * API HANDLER
 * =========================================================
 */

export default async function handler(
  req,
  res
) {
  try {
    /*
     * POST only
     */
    if (req.method !== "POST") {
      return sendJson(
        res,
        405,
        {
          ok: false,
          error: "Method Not Allowed",
        }
      );
    }

    /*
     * -------------------------------------------------------
     * BASIC AUTH
     * -------------------------------------------------------
     */

    const creds =
      parseBasicAuth(req);

    const expectedUser =
      process.env.MAIL_USER || "";

    const expectedPass =
      process.env.MAIL_PASS || "";

    if (
      !expectedUser ||
      !expectedPass
    ) {
      return sendJson(
        res,
        500,
        {
          ok: false,
          error:
            "Missing MAIL_USER/MAIL_PASS env vars",
        }
      );
    }

    if (
      !creds ||
      creds.user !== expectedUser ||
      creds.pass !== expectedPass
    ) {
      return unauthorized(res);
    }

    /*
     * -------------------------------------------------------
     * REQUEST BODY
     * -------------------------------------------------------
     */

    const body =
      typeof req.body === "string"
        ? JSON.parse(
            req.body || "{}"
          )
        : req.body || {};

    /*
     * -------------------------------------------------------
     * CHECK LOB API KEY
     * -------------------------------------------------------
     */

    if (!process.env.LOB_API_KEY) {
      return sendJson(
        res,
        500,
        {
          ok: false,
          error:
            "Missing LOB_API_KEY env var",
        }
      );
    }

    /*
     * -------------------------------------------------------
     * REQUIRED FIELDS
     * -------------------------------------------------------
     */

    const agentName =
      requireField(
        body,
        "agentName"
      );

    const name =
      requireField(
        body,
        "name"
      );

    const address1 =
      requireField(
        body,
        "address1"
      );

    const address2 =
      requireField(
        body,
        "address2"
      ) || "";

    const city =
      requireField(
        body,
        "city"
      );

    const state =
      requireField(
        body,
        "state"
      );

    const zip =
      requireField(
        body,
        "zip"
      );

    const phone =
      requireField(
        body,
        "phone"
      );

    const deviceType =
      requireField(
        body,
        "deviceType"
      );

    const missing = [];

    if (!agentName) {
      missing.push(
        "agentName"
      );
    }

    if (!name) {
      missing.push(
        "name"
      );
    }

    if (!address1) {
      missing.push(
        "address1"
      );
    }

    if (!city) {
      missing.push(
        "city"
      );
    }

    if (!state) {
      missing.push(
        "state"
      );
    }

    if (!zip) {
      missing.push(
        "zip"
      );
    }

    if (!phone) {
      missing.push(
        "phone"
      );
    }

    if (!deviceType) {
      missing.push(
        "deviceType"
      );
    }

    if (missing.length) {
      return sendJson(
        res,
        400,
        {
          ok: false,
          error:
            `Missing required fields: ${missing.join(", ")}`,
        }
      );
    }

    /*
     * -------------------------------------------------------
     * 1) GENERATE USPS RETURN LABEL
     * -------------------------------------------------------
     */

    const baseUrl =
      getBaseUrl(req);

    const labelResp =
      await fetch(
        `${baseUrl}/api/create-label`,
        {
          method: "POST",
          headers: {
            "Content-Type":
              "application/json",
          },
          body:
            JSON.stringify(body),
        }
      );

    const labelJson =
      await labelResp
        .json()
        .catch(() => null);

    if (
      !labelResp.ok ||
      !labelJson?.labelData
    ) {
      return sendJson(
        res,
        400,
        {
          ok: false,
          error:
            labelJson?.error ||
            labelJson?.message ||
            "Label creation failed",
          httpStatus:
            labelResp.status,
          details:
            labelJson,
        }
      );
    }

    const trackingNumber =
      labelJson.trackingNumber ||
      labelJson.tracking_number ||
      "";

    const weightOz =
      normalizeWeightOz(body);

    /*
     * -------------------------------------------------------
     * 2) BUILD COMBINED PDF
     * -------------------------------------------------------
     */

    const combinedPdfBuffer =
      await buildInstructionsPlusLabelPdf({
        labelBase64:
          labelJson.labelData,
      });

    /*
     * -------------------------------------------------------
     * 3) SEND TO LOB
     * -------------------------------------------------------
     */

    const form =
      new FormData();

    /*
     * Recipient
     */

    form.set(
      "to[name]",
      name
    );

    form.set(
      "to[address_line1]",
      address1
    );

    if (address2) {
      form.set(
        "to[address_line2]",
        address2
      );
    }

    form.set(
      "to[address_city]",
      city
    );

    form.set(
      "to[address_state]",
      state
    );

    form.set(
      "to[address_zip]",
      zip
    );

    /*
     * Sender
     */

    form.set(
      "from[name]",
      process.env.LOB_FROM_NAME ||
        "Connect America"
    );

    form.set(
      "from[address_line1]",
      process.env.LOB_FROM_ADDRESS1 ||
        "3 Bala Plaza West"
    );

    form.set(
      "from[address_city]",
      process.env.LOB_FROM_CITY ||
        "Bala Cynwyd"
    );

    form.set(
      "from[address_state]",
      process.env.LOB_FROM_STATE ||
        "PA"
    );

    form.set(
      "from[address_zip]",
      process.env.LOB_FROM_ZIP ||
        "19004"
    );

    /*
     * -------------------------------------------------------
     * LOB LETTER OPTIONS
     * -------------------------------------------------------
     */

    form.set(
      "color",
      "true"
    );

    form.set(
      "use_type",
      "operational"
    );

    /*
     * Lob still inserts the mailing-address page.
     * This remains unchanged.
     */
    form.set(
      "address_placement",
      "insert_blank_page"
    );

    /*
     * -------------------------------------------------------
     * ATTACH COMBINED PDF
     * -------------------------------------------------------
     */

    form.set(
      "file",
      new Blob(
        [combinedPdfBuffer],
        {
          type:
            "application/pdf",
        }
      ),
      "return-label-and-instructions.pdf"
    );

    /*
     * -------------------------------------------------------
     * CALL LOB
     * -------------------------------------------------------
     */

    const auth =
      Buffer.from(
        `${process.env.LOB_API_KEY}:`
      ).toString("base64");

    const lobResp =
      await fetch(
        "https://api.lob.com/v1/letters",
        {
          method: "POST",
          headers: {
            Authorization:
              `Basic ${auth}`,
          },
          body: form,
        }
      );

    /*
     * Read raw response first so
     * Lob errors are easier to debug.
     */
    const lobText =
      await lobResp.text();

    let lobJson = null;

    try {
      lobJson =
        lobText
          ? JSON.parse(lobText)
          : null;
    } catch {
      lobJson = {
        raw: lobText,
      };
    }

    /*
     * -------------------------------------------------------
     * LOB ERROR
     * -------------------------------------------------------
     */

    if (
      !lobResp.ok ||
      !lobJson?.id
    ) {
      return sendJson(
        res,
        400,
        {
          ok: false,

          error:
            getLobErrorMessage(
              lobJson,
              "Lob letter creation failed"
            ),

          httpStatus:
            lobResp.status,

          details:
            lobJson,

          debug: {
            to: {
              name,
              address1,
              address2,
              city,
              state,
              zip,
            },

            from: {
              name:
                process.env
                  .LOB_FROM_NAME ||
                "Connect America",

              address1:
                process.env
                  .LOB_FROM_ADDRESS1 ||
                "3 Bala Plaza West",

              city:
                process.env
                  .LOB_FROM_CITY ||
                "Bala Cynwyd",

              state:
                process.env
                  .LOB_FROM_STATE ||
                "PA",

              zip:
                process.env
                  .LOB_FROM_ZIP ||
                "19004",
            },

            lobRaw:
              lobText || null,
          },
        }
      );
    }

    /*
     * -------------------------------------------------------
     * SUCCESS
     * -------------------------------------------------------
     */

    return sendJson(
      res,
      200,
      {
        ok: true,

        agentName,

        uspsTrackingNumber:
          trackingNumber || null,

        weightOz:
          weightOz || null,

        lobLetterId:
          lobJson.id,

        lobStatus:
          lobJson.status || null,
      }
    );
  } catch (e) {
    return sendJson(
      res,
      500,
      {
        ok: false,

        error:
          e?.message ||
          String(e),

        stack:
          process.env.NODE_ENV !==
          "production"
            ? e?.stack || null
            : undefined,
      }
    );
  }
}

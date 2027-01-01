import { mkdir, writeFile } from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { Resend } from "resend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 12;
const MAX_NOTE_LENGTH = 4000;

const recipient =
  process.env.STEVEN_BARTLETT_TO_EMAIL ??
  process.env.AUTH_STATS_TO_EMAIL ??
  "hanwokki@gmail.com";
const fromEmail = process.env.AUTH_STATS_FROM_EMAIL ?? "onboarding@resend.dev";

type SavedFile = {
  filename: string;
  bytes: Buffer;
  contentType: string;
};

const safeName = (name: string) => {
  const base = name.split(/[/\\]/).pop() || "file";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
  return cleaned || "file";
};

const readUpload = async (value: FormDataEntryValue | null) => {
  if (!(value instanceof File) || value.size === 0) return null;
  const bytes = Buffer.from(await value.arrayBuffer());
  return {
    filename: safeName(value.name || "file"),
    bytes,
    contentType: value.type || "application/octet-stream",
  } satisfies SavedFile;
};

const saveLocally = async (stamp: string, files: SavedFile[], note: string) => {
  const dir = path.join(process.cwd(), "data", "steven-bartlett", stamp);
  await mkdir(dir, { recursive: true });
  if (note) {
    await writeFile(path.join(dir, "note.txt"), note, "utf8");
  }
  await Promise.all(
    files.map((file) => writeFile(path.join(dir, file.filename), file.bytes)),
  );
  return dir;
};

const emailUploads = async (
  stamp: string,
  files: SavedFile[],
  note: string,
) => {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;

  const resend = new Resend(apiKey);
  const lines = [
    "Steven Bartlett intake",
    `Time: ${stamp}`,
    `Files: ${files.map((file) => file.filename).join(", ") || "none"}`,
    "",
    note || "(no written note)",
  ];

  await resend.emails.send({
    from: fromEmail,
    to: [recipient],
    subject: "Steven Bartlett project note",
    text: lines.join("\n"),
    attachments: files.map((file) => ({
      filename: file.filename,
      content: file.bytes,
    })),
  });
  return true;
};

export async function POST(request: Request) {
  try {
    const form = await request.formData();
    const note = String(form.get("note") ?? "")
      .trim()
      .slice(0, MAX_NOTE_LENGTH);

    const uploads: SavedFile[] = [];
    const audio = await readUpload(form.get("audio"));
    if (audio) uploads.push(audio);

    for (const entry of form.getAll("files")) {
      const file = await readUpload(entry);
      if (file) uploads.push(file);
    }

    if (uploads.length === 0 && !note) {
      return NextResponse.json(
        { error: "Add a recording, file, or note." },
        { status: 400 },
      );
    }

    if (uploads.length > MAX_FILES + 1) {
      return NextResponse.json({ error: "Too many files." }, { status: 400 });
    }

    const totalBytes = uploads.reduce(
      (sum, file) => sum + file.bytes.length,
      0,
    );
    if (totalBytes > MAX_TOTAL_BYTES) {
      return NextResponse.json(
        { error: "Uploads are too large." },
        { status: 413 },
      );
    }

    const usedNames = new Set<string>();
    const uniqueUploads = uploads.map((file) => {
      let filename = file.filename;
      let index = 2;
      while (usedNames.has(filename)) {
        const ext = path.extname(file.filename);
        const stem = path.basename(file.filename, ext);
        filename = `${stem}-${index}${ext}`;
        index += 1;
      }
      usedNames.add(filename);
      return { ...file, filename };
    });

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let saved = false;
    let emailed = false;

    try {
      await saveLocally(stamp, uniqueUploads, note);
      saved = true;
    } catch (error) {
      console.warn("Steven Bartlett local save failed.", error);
    }

    try {
      emailed = await emailUploads(stamp, uniqueUploads, note);
    } catch (error) {
      console.warn("Steven Bartlett email failed.", error);
    }

    if (!saved && !emailed) {
      return NextResponse.json(
        { error: "Could not store the upload." },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.warn("Steven Bartlett upload failed.", error);
    return NextResponse.json({ error: "Upload failed." }, { status: 500 });
  }
}

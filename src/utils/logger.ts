import path from "path";
import winston from "winston";

const { combine, timestamp, printf, colorize, json } = winston.format;

const consoleFmt = printf(({ level, message, timestamp: ts }) => {
  return `[${ts}] ${level}: ${message}`;
});

const LOG_DIR = path.join(__dirname, "..", "..", "logs");
const LOG_FILE = process.env["LOG_FILE"] ?? path.join(LOG_DIR, "bot.log.json");

export const logger = winston.createLogger({
  level: process.env["LOG_LEVEL"] ?? "info",
  transports: [
    new winston.transports.Console({
      format: combine(
        colorize(),
        timestamp({ format: "HH:mm:ss" }),
        consoleFmt
      ),
    }),
    new winston.transports.File({
      filename: LOG_FILE,
      format: combine(timestamp(), json()),
    }),
  ],
});

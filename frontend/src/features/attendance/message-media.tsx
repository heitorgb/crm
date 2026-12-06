import { useEffect, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { apiRequestBlob } from '@/lib/api-client';
import type { ConversationMessage } from '@/types/attendance';
import { attachmentPath } from './services/attendance-service';
import { isVideoMessage, mediaErrorLabel } from './media-message-utils';
import { useAttachmentBlob } from './queries';
import { AudioPlayer } from './audio-player';
import { MessageTranscription } from './message-transcription';
import { VideoPlayer } from './video-player';

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function useObjectUrl(blob: Blob | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    if (!blob) {
      queueMicrotask(() => {
        if (active) setUrl(null);
      });
      return () => {
        active = false;
      };
    }

    const nextUrl = URL.createObjectURL(blob);
    queueMicrotask(() => {
      if (active) setUrl(nextUrl);
    });

    return () => {
      active = false;
      URL.revokeObjectURL(nextUrl);
    };
  }, [blob]);

  return url;
}

interface MediaProps {
  conversationId: string;
  message: ConversationMessage;
}

export function MessageMedia({ conversationId, message }: MediaProps) {
  const errorLabel = mediaErrorLabel(message.metadata);
  const attachment = message.attachments[0];

  if (errorLabel) {
    return <p className="text-xs italic opacity-80">{errorLabel}</p>;
  }

  if (!attachment) {
    return <p className="text-xs italic opacity-80">{message.type === 'AUDIO' ? 'Preparando áudio…' : 'Preparando mídia…'}</p>;
  }

  switch (message.type) {
    case 'IMAGE':
      return <MessageImage conversationId={conversationId} message={message} />;
    case 'STICKER':
      return <MessageSticker conversationId={conversationId} message={message} />;
    case 'AUDIO':
      return <MessageAudio conversationId={conversationId} message={message} />;
    default:
      return isVideoMessage(message) ? (
        <MessageVideo conversationId={conversationId} message={message} />
      ) : (
        <MessageFile conversationId={conversationId} message={message} />
      );
  }
}

function MessageImage({ conversationId, message }: MediaProps) {
  const [open, setOpen] = useState(false);
  const attachment = message.attachments[0];
  const previewVariant = attachment.hasThumbnail ? 'thumb' : 'main';

  const previewQuery = useAttachmentBlob({
    conversationId,
    messageId: message.id,
    attachmentId: attachment.id,
    variant: previewVariant,
  });
  const previewUrl = useObjectUrl(previewQuery.data);

  const fullQuery = useAttachmentBlob({
    conversationId,
    messageId: message.id,
    attachmentId: attachment.id,
    variant: 'main',
    enabled: open,
  });
  const fullUrl = useObjectUrl(fullQuery.data);

  return (
    <div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <button
            type="button"
            className="block max-w-full overflow-hidden rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Abrir imagem"
          >
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={attachment.fileName}
                className="max-h-72 w-full max-w-xs object-cover"
              />
            ) : (
              <Skeleton className="h-40 w-56 max-w-full" />
            )}
          </button>
        </DialogTrigger>
        <DialogContent className="max-w-3xl p-2">
          {fullUrl ? (
            <img
              src={fullUrl}
              alt={attachment.fileName}
              className="max-h-[80vh] w-full object-contain"
            />
          ) : (
            <Skeleton className="h-[60vh] w-full" />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MessageSticker({ conversationId, message }: MediaProps) {
  const attachment = message.attachments[0];
  const query = useAttachmentBlob({
    conversationId,
    messageId: message.id,
    attachmentId: attachment.id,
    variant: 'main',
  });
  const url = useObjectUrl(query.data);

  if (!url) {
    return <Skeleton className="size-32 rounded-md" />;
  }

  return (
    <img
      src={url}
      alt="Figurinha"
      className="h-32 w-32 object-contain drop-shadow-sm"
      draggable={false}
    />
  );
}

function MessageAudio({ conversationId, message }: MediaProps) {
  const attachment = message.attachments[0];
  const query = useAttachmentBlob({
    conversationId,
    messageId: message.id,
    attachmentId: attachment.id,
    variant: 'main',
  });
  const url = useObjectUrl(query.data);

  if (query.isError) {
    return <p role="alert" className="text-xs">Áudio indisponível.</p>;
  }
  if (!url) {
    return <Skeleton className="h-14 w-72 max-w-full" />;
  }

  return (
    <div className="min-w-0">
      <AudioPlayer
        key={url}
        src={url}
        fileName={attachment.fileName}
        title={message.senderName ?? 'Áudio do WhatsApp'}
      />
      <MessageTranscription message={message} />
    </div>
  );
}

function MessageVideo({ conversationId, message }: MediaProps) {
  const attachment = message.attachments[0];
  const [requested, setRequested] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);

  const thumbnailQuery = useAttachmentBlob({
    conversationId,
    messageId: message.id,
    attachmentId: attachment.id,
    variant: 'thumb',
    enabled: attachment.hasThumbnail,
    retry: false,
  });
  const posterUrl = useObjectUrl(thumbnailQuery.data);

  const videoQuery = useAttachmentBlob({
    conversationId,
    messageId: message.id,
    attachmentId: attachment.id,
    variant: 'main',
    enabled: requested,
    gcTime: 0,
    retry: false,
  });
  const videoUrl = useObjectUrl(videoQuery.data);

  const handleDownload = async (): Promise<void> => {
    if (downloading) return;
    setDownloading(true);
    setDownloadFailed(false);
    try {
      const blob =
        videoQuery.data ??
        (await apiRequestBlob(
          attachmentPath(conversationId, message.id, attachment.id, 'main'),
        ));
      downloadBlob(blob, attachment.fileName);
    } catch {
      setDownloadFailed(true);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="min-w-0">
      <VideoPlayer
        src={videoUrl}
        posterUrl={posterUrl}
        fileName={attachment.fileName}
        loading={requested && videoQuery.isPending}
        unavailable={requested && videoQuery.isError}
        downloading={downloading}
        onPlay={() => setRequested(true)}
        onDownload={() => void handleDownload()}
      />
      {downloadFailed ? (
        <p role="alert" className="mt-1 text-xs">
          Não foi possível baixar o vídeo.
        </p>
      ) : null}
    </div>
  );
}

function MessageFile({ conversationId, message }: MediaProps) {
  const attachment = message.attachments[0];
  const [downloading, setDownloading] = useState(false);

  const handleDownload = async (): Promise<void> => {
    setDownloading(true);
    try {
      const blob = await apiRequestBlob(
        attachmentPath(conversationId, message.id, attachment.id, 'main'),
      );
      downloadBlob(blob, attachment.fileName);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <FileText className="size-5 shrink-0" />
      <span className="min-w-0 max-w-[12rem] truncate text-sm">{attachment.fileName}</span>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 shrink-0"
        onClick={() => void handleDownload()}
        disabled={downloading}
        aria-label="Baixar arquivo"
      >
        <Download />
      </Button>
    </div>
  );
}

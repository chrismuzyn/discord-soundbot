import {
  type AudioPlayer,
  type AudioPlayerState,
  AudioPlayerStatus,
  type DiscordGatewayAdapterCreator,
  StreamType,
  type VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import { DiscordAPIError, type Message } from "discord.js";

import type Config from "~/config/Config";
import { getPathForSound } from "~/util/SoundUtil";
import * as sounds from "~/util/db/Sounds";
import localize from "~/util/i18n/localize";

import ChannelTimeout from "./ChannelTimeout";
import PcmStream, { type PcmTrack } from "./PcmStream";
import QueueItem from "./QueueItem";
import SoundDecoder from "./SoundDecoder";

const PREFETCH_LOOKAHEAD = 5;

interface PlaybackSession {
  connection?: VoiceConnection;
  decoder: SoundDecoder;
  stream?: PcmStream;
  cleanup: Array<() => void>;
  cancelled: boolean;
}

export default class SoundQueue {
  private readonly config: Config;

  private readonly player: AudioPlayer;
  private queue: QueueItem[] = [];
  private currentSound: Nullable<QueueItem>;
  private session: Nullable<PlaybackSession>;

  constructor(config: Config) {
    this.config = config;
    this.player = createAudioPlayer();
    this.player.on("error", (error) => {
      console.error("AudioPlayer error:", error.message);
    });
  }

  public add(item: QueueItem) {
    this.queue.push(item);

    if (this.session) {
      this.prefetchUpcoming(this.session);
      this.session.stream?.notifyAvailable();
      return;
    }

    void this.startSession();
  }

  public addBefore(item: QueueItem) {
    this.queue.unshift(item);

    if (this.session) {
      this.prefetchUpcoming(this.session);
      this.session.stream?.notifyAvailable();
      return;
    }

    void this.startSession();
  }

  public next() {
    const session = this.session;
    if (!session || !this.currentSound) return;

    const connection = session.connection;
    this.finishCurrentSound(this.currentSound);
    this.stopSession(session);

    if (!this.isEmpty()) {
      void this.startSession();
      return;
    }

    if (connection) this.finishIdleConnection(connection);
  }

  public clear() {
    const session = this.session;
    if (!session) return;

    if (this.config.deleteMessages) this.deleteMessages();

    // Prevent further looping
    const currentSound = this.currentSound;
    if (currentSound) currentSound.count = 0;
    this.queue = [];

    if (this.config.deleteMessages && currentSound) {
      this.deleteCurrentMessage(currentSound);
    }

    this.currentSound = null;

    this.stopSession(session);
  }

  private isEmpty() {
    return this.queue.length === 0;
  }

  private async startSession() {
    if (this.session) return;
    if (this.isEmpty()) return;

    const firstItem = this.queue[0];
    const decoder = new SoundDecoder();
    const session: PlaybackSession = {
      decoder,
      cleanup: [],
      cancelled: false,
    };
    this.session = session;
    this.prefetchUpcoming(session);

    try {
      const connection = joinVoiceChannel({
        adapterCreator: firstItem.channel.guild.voiceAdapterCreator as DiscordGatewayAdapterCreator,
        channelId: firstItem.channel.id,
        guildId: firstItem.channel.guild.id,
      });
      session.connection = connection;

      await entersState(connection, VoiceConnectionStatus.Ready, 30_000);

      if (session.cancelled || this.session !== session) return;

      const onConnectionStateChange = (_: unknown, newState: { status: VoiceConnectionStatus }) => {
        if (session.cancelled || this.session !== session) return;

        if (
          newState.status === VoiceConnectionStatus.Disconnected ||
          newState.status === VoiceConnectionStatus.Destroyed
        ) {
          this.handleConnectionLost(session);
        }
      };
      connection.on("stateChange", onConnectionStateChange);
      session.cleanup.push(() => connection.off("stateChange", onConnectionStateChange));

      const onPlayerStateChange = (_: AudioPlayerState, newState: AudioPlayerState) => {
        if (this.session !== session) return;
        if (newState.status === AudioPlayerStatus.Idle) {
          this.handleSessionFinished(session);
        }
      };
      this.player.on("stateChange", onPlayerStateChange);
      session.cleanup.push(() => this.player.off("stateChange", onPlayerStateChange));

      const stream = new PcmStream({
        decoder,
        nextTrack: () => this.takeNextTrack(session),
        onTrackFinished: ({ item }) => this.finishCurrentSound(item),
        onTrackError: (track, error) => this.handleTrackError(session, track, error),
        waitForMoreTracks: true,
      });
      session.stream = stream;

      const resource = createAudioResource(stream, { inputType: StreamType.Raw });
      connection.subscribe(this.player);
      this.player.play(resource);
    } catch (error) {
      if (session.cancelled || this.session !== session) return;
      await this.handleSessionStartError(error, firstItem, session);
    }
  }

  private takeNextTrack(session: PlaybackSession): Nullable<PcmTrack> {
    while (!this.isEmpty() && !session.cancelled && this.session === session) {
      const item = this.queue.shift() as QueueItem;
      this.currentSound = item;
      this.prefetchUpcoming(session);

      try {
        return { item, path: getPathForSound(item.name) };
      } catch (error) {
        this.handleTrackError(session, { item, path: `sounds/${item.name}` }, error);
      }
    }

    return undefined;
  }

  private finishCurrentSound(item: QueueItem) {
    if (this.currentSound !== item) return;

    const { name, channel, message, count } = item;
    sounds.incrementCount(name);

    if (count > 1) {
      this.queue.push(new QueueItem(name, channel, message, count - 1));
    } else {
      this.deleteCurrentMessage(item);
    }

    this.currentSound = null;

    if (this.session) this.prefetchUpcoming(this.session);
  }

  private handleTrackError(session: PlaybackSession, track: PcmTrack, error: unknown) {
    if (session.cancelled || this.session !== session) return;

    console.error(`Error playing sound "${track.item.name}":`, error);

    if (this.currentSound === track.item) this.currentSound = null;
    this.deleteCurrentMessage(track.item);
    this.prefetchUpcoming(session);
  }

  private prefetchUpcoming(session: PlaybackSession) {
    if (session.cancelled) return;

    const paths = new Set<string>();
    const consider = (name: string) => {
      try {
        paths.add(getPathForSound(name));
      } catch {
        // Missing or invalid sounds are reported when playback actually reaches them.
      }
    };

    if (this.currentSound && this.currentSound.count > 1) {
      consider(this.currentSound.name);
    }

    let inspected = 0;
    for (const item of this.queue) {
      if (inspected >= PREFETCH_LOOKAHEAD) break;
      inspected++;
      consider(item.name);
    }

    paths.forEach((path) => session.decoder.prefetch(path));
  }

  private handleSessionFinished(session: PlaybackSession) {
    if (this.session !== session) return;

    const connection = session.connection;
    const unfinished = this.currentSound;

    if (unfinished) {
      console.error(`Playback stopped before "${unfinished.name}" finished.`);
      this.currentSound = null;
      this.deleteCurrentMessage(unfinished);
    }

    this.stopSession(session);

    if (!this.isEmpty()) {
      void this.startSession();
      return;
    }

    if (connection) this.finishIdleConnection(connection);
  }

  private handleConnectionLost(session: PlaybackSession) {
    if (session.cancelled || this.session !== session) return;

    const connection = session.connection;
    if (this.currentSound) this.finishCurrentSound(this.currentSound);

    this.stopSession(session);

    if (!this.isEmpty()) {
      void this.startSession();
      return;
    }

    if (connection) this.finishIdleConnection(connection);
  }

  private finishIdleConnection(connection: VoiceConnection) {
    if (!this.config.stayInChannel) {
      connection.destroy();
      return;
    }

    if (this.config.timeout > 0) ChannelTimeout.start(connection);
  }

  private stopSession(session: PlaybackSession) {
    if (this.session === session) this.session = null;
    session.cancelled = true;

    session.cleanup.forEach((cleanup) => cleanup());
    session.cleanup = [];

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop(true);
    }
    session.stream?.destroy();
    session.decoder.dispose();
  }

  private async handleSessionStartError(
    error: unknown,
    firstItem: QueueItem,
    session: PlaybackSession
  ) {
    if (this.queue[0] === firstItem) this.queue.shift();
    this.stopSession(session);

    if (
      error instanceof DiscordAPIError &&
      error.code === "VOICE_JOIN_CHANNEL" &&
      firstItem.message
    ) {
      try {
        await firstItem.message.sendableChannel.send(localize.t("errors.permissions"));
      } catch (sendError) {
        console.error("Error sending permissions message:", sendError);
      }
      return;
    }

    console.error("Error occured!", "\n", error);
  }

  private deleteMessages() {
    if (this.isEmpty()) return;

    let deleteableMessages = this.queue
      .map((item) => item.message)
      .filter((message): message is Message => !!message);

    const currentMessage = this.currentSound?.message;
    if (currentMessage) {
      deleteableMessages = deleteableMessages.filter((msg) => msg.id !== currentMessage.id);
    }

    // Do not try to delete the same sound multiple times (!combo)
    Array.from(new Set(deleteableMessages)).forEach((message) => message.delete());
  }

  private deleteCurrentMessage(item: QueueItem) {
    if (!this.config.deleteMessages) return;
    if (!item.message) return;
    if (!this.isLastSoundFromCurrentMessage(item.message)) return;
    if (this.wasMessageAlreadyDeleted(item.message)) return;

    item.message.delete();
  }

  private wasMessageAlreadyDeleted(message: Message) {
    if (!message) return false;

    return !message.channel.messages.cache.has(message.id);
  }

  private isLastSoundFromCurrentMessage(message: Message) {
    return !this.queue.some((item) => !!item.message && item.message.id === message.id);
  }
}
